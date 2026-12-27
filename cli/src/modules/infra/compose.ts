import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { Result, ok, err } from "neverthrow";
import { z } from "zod";
import type { BootPullProgress } from "../../api/server.ts";
import {
    CAPTURE_TIMEOUT_CODE,
    capture,
    inherit,
    pullImageThroughEngine,
    resolveEngineApiSocket,
    resolveImageTotalBytes,
    type ContainerRuntime,
} from "../../lib/container.ts";
import { env, isStackName, LOOPBACK_HOST, printable } from "../../lib/env.ts";
import { CONTAINER_DATA_PATH, CONTAINER_PG_PORT, DEFAULT_IMAGE, type PostgresConnection, type PostgresError } from "./postgres_types.ts";
import { formatInfraStateError, type InfraStateError } from "./mount_source.ts";
import { writeProxyConfig } from "./proxy_config.ts";
import { writeSearxngSettings } from "./searxng_config.ts";
import { messageOf } from "../../lib/cause.ts";
import { getLogger } from "../../lib/log.ts";
import { errnoCode } from "../../lib/fs.ts";

// Docker Compose orchestration for the inflexa infrastructure stack. Generates
// a compose file that places both the CLIProxyAPI proxy and the Postgres
// container on a shared `inflexa` network, so they can reach each other by
// service name (e.g. `inflexa-postgres:5432`) rather than host port mapping.
//
// Compose commands go through lib/container.ts's capture/inherit wrappers,
// which abstract `docker` vs `podman`. The compose subcommand (`docker compose`
// / `podman compose`) is a plugin of the same binary.

// Pinned by version tag AND manifest digest (`<name>:<tag>@sha256:…`): the tag names the semantics a
// reviewer checks release notes against, the digest makes a republished tag inert (the engine resolves by
// digest when both are present). NEVER a floating tag (`latest`): the launch gate's credential
// classifications are calibrated against verified proxy behavior, and an upstream push must not change that
// behavior under an unchanged install. This tag CALIBRATES four launch-gate classification points — the
// `auth_unavailable` 503 body shape, the `/v1/models` empty-until-registration boot window, the
// client-key-only 401 on `/v1/models`, and the `count_tokens` `not_found_error` body — established on
// v7.2.77 and verified again on v8.1.18. They degrade to warn-and-proceed on a mismatch by design, but a silent shape
// change would erode the gate's precision. The tag also calibrates the dead-login status messages of the management
// API (credential_state.ts), which degrade the same way. It calibrates two points of the login that FAIL the login on
// a mismatch: the saved-credential line (setup.ts), and the authorization request of each account kind (the
// `authorize` of oauth_accounts.ts: endpoint, client id, redirect). BUMP PROCEDURE: change the tag AND the digest
// (the digest of the multi-platform index) together, then verify each of those points again against a live container
// of the new tag.
// Exported because the one-shot OAuth-login container (setup.ts) must run the SAME pinned build: the
// login writes the credential file the serving proxy loads, so a version skew between the two could
// mint a shape the pinned server does not expect.
export const PROXY_IMAGE = "eceasy/cli-proxy-api:v8.1.18@sha256:070b9b60b93edfb691a80b00335fda5822afd08e99cff5c26bdc36640d745f41";
const PROXY_CONFIG_PATH = "/CLIProxyAPI/config.yaml";
const PROXY_AUTH_DIR = "/root/.cli-proxy-api";

// The SearXNG metasearch engine, pinned by dated tag AND manifest digest — the same form and for the
// same reasons as PROXY_IMAGE above: the tag names the build a reviewer checks against the SearXNG
// changelog, and the digest makes a republished tag inert. NEVER a floating tag: SearXNG moves `latest`
// daily. No launch-gate calibration point attaches to this image, so a bump is exactly one procedure:
// change the tag AND the digest together, resolving the digest of the new dated tag from the Docker Hub
// registry.
export const SEARXNG_IMAGE = "docker.io/searxng/searxng:2026.10.19-81371861f@sha256:5ed0323b5f5f8701264ef65e239a2bd83cb57098f2b971fa30bf79c06eeae271";
const SEARXNG_SETTINGS_PATH = "/etc/searxng/settings.yml";

// Container and network names are environment-aware: `inflexa-*` in production
// builds, `inflexa-dev-*` in dev runs, or INFLEXA_STACK_NAME in a dev run. This prevents a dev session's
// containers from colliding with (or shadowing) a user's installed binary's containers, and a second dev stack from
// replacing the containers of the first.
const PREFIX = env.stackName;
export const PROXY_CONTAINER_NAME = `${PREFIX}-cliproxy`;
export const POSTGRES_CONTAINER_NAME = `${PREFIX}-postgres`;
export const SEARXNG_CONTAINER_NAME = `${PREFIX}-searxng`;
// Quoted in the compose file wherever it stands alone: a name such as `true` or `0` is a boolean or a number in an
// unquoted YAML scalar, and compose then refuses the file with a type error that names no variable.
const NETWORK_NAME = PREFIX;

/**
 * The engine-held volume that carries the Postgres data on a Windows host (see
 * {@link postgresDataLocation}). Channel-aware through `PREFIX`, the same as the container names, so a
 * dev stack and an installed binary never share a cluster.
 *
 * The compose file declares it with an explicit `name:`. Without one, the compose tool prefixes the
 * project name, and the result then depends on the provider (`docker-compose`, `podman-compose`). An
 * explicit name is the ONE name the CLI knows, so {@link removePostgresVolume} can address the volume
 * through the engine with no compose file on disk — the same reason {@link composeProxyRunning} asks the
 * engine and not the compose tool.
 */
export const POSTGRES_VOLUME_NAME = `${PREFIX}-postgres-data`;

/**
 * Escape a value for use inside a YAML double-quoted string (`"…"`) of the compose file, thus the container gets the exact
 * value. A raw control character, line separator, or noncharacter (U+FFFE, U+FFFF) folds to a space or makes the file
 * invalid, thus each one is a YAML escape. The compose tool reads `$VAR` and `${VAR}` in a value as a variable, thus `$`
 * is `$$`. No escape carries a NUL or a lone surrogate into an environment variable: the setup answers and the settings
 * route refuse them. A config.json that a person edits by hand is not checked: such a NUL fails at the container create,
 * and a lone surrogate reaches the file as U+FFFD.
 */
function escapeYaml(s: string): string {
    let escaped = "";
    for (const c of s) {
        const code = c.codePointAt(0) ?? 0;
        if (c === "\\" || c === '"') escaped += `\\${c}`;
        else if (c === "$") escaped += "$$";
        else if (c === "\n") escaped += "\\n";
        else if (c === "\u2028") escaped += "\\L";
        else if (c === "\u2029") escaped += "\\P";
        else if (c === "\ufffe" || c === "\uffff") escaped += `\\u${code.toString(16)}`;
        else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) escaped += `\\x${code.toString(16).padStart(2, "0")}`;
        else escaped += c;
    }
    return escaped;
}

/**
 * The host facts that shape the compose file and its mount manifest: the platform, and the three
 * bind-mount sources. Every production caller omits it and gets {@link realHost}; only a test supplies
 * one. It is the `EngineSocketProbes` pattern of lib/container.ts.
 *
 * The PATHS are part of the seam, not only the platform, because `env` fixes them at import from the
 * platform the test runs on. Without them, no test on a POSIX host can put a backslash path through
 * the template, and the Windows branch has no maintainer host to run on.
 */
export type ComposeHost = {
    /** Decides where the Postgres data lives — see {@link postgresDataLocation}. */
    platform: NodeJS.Platform;
    /** Host path of the proxy config FILE, bind-mounted into the proxy container. */
    cliproxyConfigPath: string;
    /** Host path of the provider-credential directory, bind-mounted into the proxy container. */
    cliproxyAuthDir: string;
    /** Host path of the Postgres data directory. Mounted only where the location is a bind mount. */
    postgresDataDir: string;
    /** Host path of the SearXNG settings FILE, bind-mounted read-only into the searxng container. */
    searxngSettingsPath: string;
};

// A function, not a constant: the paths are read at call time, exactly as the template read `env`
// before the seam existed.
function realHost(): ComposeHost {
    return {
        platform: process.platform,
        cliproxyConfigPath: env.cliproxyConfigPath,
        cliproxyAuthDir: env.cliproxyAuthDir,
        postgresDataDir: env.postgresDataDir,
        searxngSettingsPath: env.searxngSettingsPath,
    };
}

/** Where the Postgres service persists its cluster: a host directory, or an engine-held named volume. */
export type PostgresDataLocation = { kind: "bind"; path: string } | { kind: "volume"; name: string };

/**
 * The single fact that the compose template, the mount manifest, and the `--delete-data` prompt all read,
 * so the three cannot disagree about where the Postgres data is.
 *
 * A Windows host gets a named volume. The file share between a Windows host and the Linux machine of the
 * engine refuses `chmod`, and `initdb` must set the mode of its data directory — so on a bind mount it
 * fails at every start, and `restart: unless-stopped` turns that into a restart loop. A `user:` override
 * or a different `PGDATA` does not help: the share refuses `chmod` for every user, at every path below
 * the mount.
 *
 * The key is the PLATFORM, not the engine: the cause is the host file share, which every engine on
 * Windows has, and a named volume is correct under each of them. A Linux binary inside WSL reads `linux`
 * and keeps its data on a Linux file system, so it keeps the bind mount.
 *
 * Every other platform keeps the bind mount. Existing macOS and Linux installs hold their DBOS state and
 * their vectors in that directory; a named volume there would orphan the data for no gain.
 */
export function postgresDataLocation(host: ComposeHost = realHost()): PostgresDataLocation {
    return host.platform === "win32" ? { kind: "volume", name: POSTGRES_VOLUME_NAME } : { kind: "bind", path: host.postgresDataDir };
}

/** The chat-backend connection modes that shape which services the compose file defines. */
export type ConnectionMode = "cliproxy" | "direct";

/**
 * Generate a Docker Compose file for the infra stack. The compose file is YAML; we template it as a
 * string to avoid a YAML dep.
 *
 * Connection-aware: `cliproxy` mode defines BOTH the CLIProxyAPI proxy and Postgres; `direct` mode
 * defines Postgres ONLY — a direct connection reaches the user's own endpoint with
 * `INFLEXA_MODEL_API_KEY`, so the managed proxy is never provisioned. Postgres is mode-independent.
 *
 * Regeneration contract: every compose entry point (`inflexa setup`, the TUI-launch gate
 * `ensureProxyReady`, `inflexa up`, and the Postgres readiness gate `ensurePostgresReady`) rewrites the
 * file from the current configuration via {@link writeComposeFile} before invoking the engine — there is
 * no write-if-missing path. So the file the engine executes and the mount-source manifest the guard
 * provisions ({@link mountManifest}) always derive from the SAME mode in the SAME invocation: a compose
 * file left on disk under an earlier mode can never out-drift the guard, and switching modes rewrites the
 * file coherently — proxy service dropped for direct, present again for cliproxy. `inflexa down` only
 * stops what is running and never rewrites the file.
 *
 * The SearXNG service takes the Postgres position, not the proxy position: it is mode-independent
 * (defined in `direct` mode too), always after the Postgres block, on the shared network. The harness
 * reads it for `web_search`; an engine that is down is a normal tool error, so no readiness gate here.
 */
export function generateComposeFile(conn: PostgresConnection, mode: ConnectionMode, host: ComposeHost = realHost()): string {
    // Every host path goes through escapeYaml: inside a double-quoted scalar a backslash starts an
    // escape, so a raw `C:\Users\…` reads `\U` as a Unicode escape and the compose tool rejects the file.
    // Escaping is lossless — the parser gives back the exact path. Single quotes were set aside (a path
    // can hold `'`, which needs a second escape function), and so were forward slashes (they change the
    // text of the path the engine gets).
    const data = postgresDataLocation(host);
    const dataSource = data.kind === "bind" ? escapeYaml(data.path) : data.name;
    // A named volume must be declared at the top level. The bind-mount form declares nothing, so the
    // file of a host that is not Windows has no `volumes:` block at all.
    const volumesBlock =
        data.kind === "volume"
            ? `
volumes:
  ${data.name}:
    name: ${data.name}
`
            : "";
    const proxyService =
        mode === "cliproxy"
            ? `  ${PROXY_CONTAINER_NAME}:
    image: ${PROXY_IMAGE}
    container_name: ${PROXY_CONTAINER_NAME}
    restart: unless-stopped
    ports:
      # Loopback-only: the proxy holds provider credentials, so publish it where only this host can reach it, never the LAN.
      - "${LOOPBACK_HOST}:${env.cliproxyPort}:${env.cliproxyContainerPort}"
    volumes:
      - "${escapeYaml(host.cliproxyConfigPath)}:${PROXY_CONFIG_PATH}"
      - "${escapeYaml(host.cliproxyAuthDir)}:${PROXY_AUTH_DIR}"
    networks:
      - "${NETWORK_NAME}"

`
            : "";
    return `# Generated by inflexa setup — do not edit by hand.
# Regenerated on every setup run; manual changes will be overwritten.

name: "${PREFIX}"
services:
${proxyService}  ${POSTGRES_CONTAINER_NAME}:
    image: ${DEFAULT_IMAGE}
    container_name: ${POSTGRES_CONTAINER_NAME}
    restart: unless-stopped
    ports:
      # Loopback-only: bind to this host alone so the DB (well-known constant creds) is never reachable from the LAN.
      - "${LOOPBACK_HOST}:${conn.port}:${CONTAINER_PG_PORT}"
    environment:
      POSTGRES_DB: "${escapeYaml(conn.database)}"
      POSTGRES_USER: "${escapeYaml(conn.user)}"
      POSTGRES_PASSWORD: "${escapeYaml(conn.password)}"
    volumes:
      - "${dataSource}:${CONTAINER_DATA_PATH}"
    networks:
      - "${NETWORK_NAME}"

  ${SEARXNG_CONTAINER_NAME}:
    image: ${SEARXNG_IMAGE}
    container_name: ${SEARXNG_CONTAINER_NAME}
    restart: unless-stopped
    ports:
      # Loopback-only: the engine answers anyone who reaches the port, and the only listener that must
      # reach it is the harness on this host — never the LAN.
      - "${LOOPBACK_HOST}:${env.searxngPort}:8080"
    volumes:
      # Read-only: the CLI owns and provisions the settings; the engine must never write them back.
      - "${escapeYaml(host.searxngSettingsPath)}:${SEARXNG_SETTINGS_PATH}:ro"
    networks:
      - "${NETWORK_NAME}"

networks:
  "${NETWORK_NAME}":
    driver: bridge
${volumesBlock}`;
}

/** The file that the CLI writes holds a few KB. A larger file, or a file that is not regular, is not a file of the CLI. */
const COMPOSE_FILE_MAX_BYTES = 64 * 1024;

/**
 * The reason to refuse a write or a `down` of the compose file, or `null`. The file is in the data root, and so are the
 * Postgres data directory and the proxy credentials. A file whose project is not the stack of this process shows that a
 * second stack (a different `INFLEXA_STACK_NAME`) uses this data root. It would share the Postgres data with the first
 * stack, and two proxies on one credential directory corrupt its OAuth refresh token. A `down` would also stop the
 * project of the first stack. The container names differ between the stacks, thus {@link postgresRootConflict} cannot
 * see this case.
 *
 * A person who renames the stack of one data root gets the refusal too. The message tells how to stop the old stack.
 *
 * {@link postgresRootConflict} runs this check first, thus each early gate and {@link composeUp} refuse before a login
 * or a write. The check is a refusal of a wrong setup, not a lock: two first runs at the same instant can both pass.
 * Only a missing file passes without a read. Any other read error refuses, because the owner is then not known. The CLI
 * writes the owner as one top-level `name: <stack>` line, thus each other spelling of the key, or no key, refuses too.
 */
export function composeFileConflict(): string | null {
    const path = printable(env.composeFilePath);
    const unreadable = (cause: unknown): string =>
        `Cannot read the compose file ${path}, thus its stack is not known: ${printable(messageOf(cause))}. Make the file readable, or delete it.`;
    const stats = Result.fromThrowable(
        () => statSync(env.composeFilePath),
        (cause) => cause,
    )();
    if (stats.isErr()) return errnoCode(stats.error) === "ENOENT" ? null : unreadable(stats.error);
    if (!stats.value.isFile() || stats.value.size > COMPOSE_FILE_MAX_BYTES) {
        const what = stats.value.isFile() ? `it holds ${stats.value.size} bytes, more than ${COMPOSE_FILE_MAX_BYTES}` : "it is not a regular file";
        return `The compose file ${path} is not a file of the CLI (${what}), thus its stack is not known. Delete it.`;
    }
    const read = Result.fromThrowable(
        () => readFileSync(env.composeFilePath, "utf8"),
        (cause) => cause,
    )();
    if (read.isErr()) return unreadable(read.error);
    const nameLines = read.value.split("\n").filter((line) => line.startsWith("name") && line.slice("name".length).trimStart().startsWith(":"));
    const [nameLine] = nameLines;
    const declared = nameLines.length === 1 && nameLine?.startsWith("name: ") ? nameLine.slice("name: ".length).trim() : "";
    if (declared === "") {
        return `The compose file ${path} has no top-level \`name: <stack>\` line, thus its stack is not known. Stop its containers, then delete the file.`;
    }
    const owner = declared.startsWith('"') && declared.endsWith('"') ? declared.slice(1, -1) : declared;
    if (owner === env.stackName) return null;
    return (
        `The compose file ${path} belongs to the stack ${printable(owner)}, but this process runs the stack ${printable(env.stackName)}. ` +
        `Two stacks must not share a data root. Give this stack its own data home and config home (an absolute XDG_DATA_HOME and XDG_CONFIG_HOME). ` +
        (isStackName(owner)
            ? `To rename the stack of this data root, run \`INFLEXA_STACK_NAME=${owner} inflexa down\`, then delete the compose file.`
            : `To rename the stack of this data root, stop its containers, then delete the compose file.`)
    );
}

/**
 * Write the compose file to `env.composeFilePath` for the given connection mode (see
 * {@link generateComposeFile} for the service set each mode defines). Creates parent dirs. Returns a
 * typed error so the caller can surface it without a try/catch. Always overwrites — this is an
 * authoritative regeneration point, so callers switching modes rewrite the file coherently.
 */
export function writeComposeFile(conn: PostgresConnection, mode: ConnectionMode): Result<void, PostgresError> {
    const conflict = composeFileConflict();
    if (conflict !== null) return err({ type: "data_root_conflict", message: conflict });
    return Result.fromThrowable(
        () => {
            mkdirSync(dirname(env.composeFilePath), { recursive: true });
            // The file holds the Postgres password. The mode option applies only at the creation, thus a rewrite sets it again.
            writeFileSync(env.composeFilePath, generateComposeFile(conn, mode), { mode: 0o600 });
            chmodSync(env.composeFilePath, 0o600);
        },
        (cause): PostgresError => ({
            type: "compose_file_write_failed",
            message: `Failed to write compose file: ${messageOf(cause)}`,
        }),
    )();
}

function composeArgs(subcommand: string[]): string[] {
    return ["compose", "-f", env.composeFilePath, ...subcommand];
}

// --- mount-source integrity ------------------------------------------------

/**
 * A host-side bind-mount source the compose stack requires, tagged with how to provision it. `file`
 * sources carry a provisioner because their content matters (the proxy config must exist with its
 * canonical bytes); `directory` sources are `mkdir -p`-ed, since an engine-manufactured directory there
 * is indistinguishable from a correctly-provisioned one.
 */
type MountSource = { kind: "file"; path: string; provision: () => Promise<Result<void, InfraStateError>> } | { kind: "directory"; path: string };

/**
 * The bind-mount sources for `mode`, mirroring the volumes {@link generateComposeFile} emits from the
 * SAME mode/connection facts — so the manifest and the compose template cannot drift (a mount added to
 * one without the other is caught by the manifest-coverage test). cliproxy mode adds the proxy config
 * file (provisioned by {@link writeProxyConfig}) and the credential dir; both modes mount the Postgres
 * data dir where {@link postgresDataLocation} is a bind mount. Direct mode has no proxy service, so it
 * lists no proxy sources.
 *
 * A named volume is NOT a mount source: the engine holds it, and no host path backs it. So on a Windows
 * host the manifest lists no Postgres data directory, and the guard never makes a directory that nothing
 * mounts (the no-litter policy).
 */
export function mountManifest(mode: ConnectionMode, host: ComposeHost = realHost()): MountSource[] {
    const sources: MountSource[] = [];
    if (mode === "cliproxy") {
        // The guard needs only writeProxyConfig's side-effect (heal/write); discard its created/apiKey
        // outcome to a uniform void Result so every file source has one provisioner shape.
        // writeProxyConfig always writes `env.cliproxyConfigPath`, NOT `host.cliproxyConfigPath`: a test
        // host changes the path the manifest LISTS, never the path the provisioner writes.
        sources.push({ kind: "file", path: host.cliproxyConfigPath, provision: async () => (await writeProxyConfig()).map((): void => undefined) });
        sources.push({ kind: "directory", path: host.cliproxyAuthDir });
    }
    const data = postgresDataLocation(host);
    if (data.kind === "bind") sources.push({ kind: "directory", path: data.path });
    // Mode-independent, like the service itself: every mode's compose file mounts the settings file.
    // writeSearxngSettings always writes `env.searxngSettingsPath`, NOT `host.searxngSettingsPath`, for
    // the reason two lines above: a test host changes the path the manifest LISTS, never the path the
    // provisioner writes.
    sources.push({ kind: "file", path: host.searxngSettingsPath, provision: writeSearxngSettings });
    return sources;
}

/**
 * The mount-source integrity guard — the single seam every compose-up path funnels through (it runs at
 * the top of {@link composeUp}, and `composeUp` requiring `mode` is what makes it impossible for any
 * caller to reach the engine without it). Walks the manifest for `mode` BEFORE the engine is invoked:
 * directory sources are `mkdir -p`-ed; file sources run their provisioner, which heals an empty
 * engine-manufactured directory and refuses a non-empty occupant. This guarantees the engine is never
 * the creator of a mount source — a role in which it would create a directory, wedging the file-typed
 * proxy config with EISDIR on every later write.
 */
export async function ensureMountSources(mode: ConnectionMode, host: ComposeHost = realHost()): Promise<Result<void, InfraStateError>> {
    for (const source of mountManifest(mode, host)) {
        if (source.kind === "directory") {
            try {
                await mkdir(source.path, { recursive: true });
            } catch (cause) {
                // Bridge mkdir's throw into the Result channel (neverthrow-first boundary wrapper).
                return err({ type: "io_failed", path: source.path, cause });
            }
        } else {
            const provisioned = await source.provision();
            if (provisioned.isErr()) return err(provisioned.error);
        }
    }
    return ok(undefined);
}

/** The mounts of a container as `inspect` prints them. Each other field of a mount stays out. */
const containerMountsSchema = z.array(z.object({ Source: z.string().optional(), Name: z.string().optional(), Destination: z.string() }));

/**
 * Whether the mount `source` that the engine reports is the host path `expected`. The engine of Docker Desktop can
 * report the path with the prefix of its own machine (`/host_mnt/...`), and macOS can report the real path of a
 * symbolic link, thus the check accepts a suffix match on either spelling of `expected`.
 */
function isSameHostPath(source: string, expected: string): boolean {
    const real = Result.fromThrowable(
        (path: string) => realpathSync(path, "utf8"),
        () => null,
    )(expected).unwrapOr(null);
    const spellings = real === null ? [resolve(expected)] : [resolve(expected), real];
    return spellings.some((spelling) => source === spelling || source.endsWith(spelling));
}

/**
 * The reason to refuse a compose of the stack, or `null`. The container names and the compose project are per machine,
 * but the data root is per process. A compose from a second root would recreate the RUNNING Postgres container on the
 * data of that root, under the server of the first root that uses it. A stopped or absent container is no conflict:
 * nothing uses it, thus a recreate loses nothing.
 *
 * Only the bind mount needs the check. Windows keeps the Postgres data in one named volume and refuses a custom root
 * (`resolveDataRoot` in lib/env.ts), thus each process on Windows names the same volume.
 *
 * {@link composeUp} runs the check for each caller. `ensureProxyReady` also runs it before the provider login, thus a
 * person on a second root sees the refusal before any prompt.
 */
export async function postgresRootConflict(
    rt: ContainerRuntime,
    host: ComposeHost = realHost(),
    opts: { readonly timeoutMs?: number } = {},
): Promise<string | null> {
    const stackConflict = composeFileConflict();
    if (stackConflict !== null) return stackConflict;
    const location = postgresDataLocation(host);
    if (location.kind === "volume") return null;
    const { code, stdout } = await capture(rt, ["container", "inspect", "--format", "{{.State.Running}} {{json .Mounts}}", POSTGRES_CONTAINER_NAME], opts);
    if (code === CAPTURE_TIMEOUT_CODE)
        return `${rt.label} did not say in time if ${POSTGRES_CONTAINER_NAME} runs with the data of a different root, thus nothing started. Make sure that ${rt.label} answers, then try again.`;
    if (code !== 0) return null;
    const line = stdout.trim();
    const space = line.indexOf(" ");
    if (space < 0 || line.slice(0, space) !== "true") return null;
    const mounts = JSON.parseWith(line.slice(space + 1), containerMountsSchema);
    const source = mounts?.find((mount) => mount.Destination === CONTAINER_DATA_PATH)?.Source;
    if (source === undefined || isSameHostPath(source, location.path)) return null;
    return (
        `The running ${POSTGRES_CONTAINER_NAME} keeps its data in ${source}, but this data root puts it in ${location.path}. ` +
        `Stop the server and the stack of the other root first: run \`inflexa server stop\`, then \`INFLEXA_DATA_DIR=${dirname(source)} inflexa down\`. Then run the command again.`
    );
}

/**
 * Start all services in the compose file. A running service whose configuration is unchanged stays as it is; compose
 * recreates a service whose configuration changed, for example a published port, and the data mount stays. The move of
 * an installation to new stack ports depends on that recreate. Requires
 * the connection `mode` so the mount-source integrity guard runs first: `compose up -d` is the ONE step
 * that manufactures a missing bind-mount source, and the engine always creates it as a DIRECTORY —
 * fatal for the file-typed proxy config. Threading `mode` through this seam (rather than a per-caller
 * guard) is what makes the guard impossible to bypass. `timeoutMs` bounds each engine command, and a command that passes
 * it is killed and fails the start.
 */
export async function composeUp(rt: ContainerRuntime, mode: ConnectionMode, opts: { readonly timeoutMs?: number } = {}): Promise<Result<void, PostgresError>> {
    const conflict = await postgresRootConflict(rt, realHost(), opts);
    if (conflict !== null) return err({ type: "data_root_conflict", message: conflict });
    const guard = await ensureMountSources(mode);
    if (guard.isErr()) return err({ type: "mount_source_unavailable", message: formatInfraStateError(guard.error) });

    // --remove-orphans: the compose file is regenerated from config at every entry point, so a service
    // dropped by a mode switch (e.g. the proxy vanishing when the connection flips to direct) would
    // otherwise leave its old container running unmanaged — the flag makes the engine reap it.
    const { code, stderr } = await capture(rt, composeArgs(["up", "-d", "--remove-orphans"]), opts);
    if (code !== 0) {
        return err({
            type: "container_start_failed",
            message: `Failed to start containers via compose.${stderr ? `\n  ${stderr.trim()}` : ""}\n  Check that ${rt.label} Compose is installed.`,
        });
    }
    return ok(undefined);
}

/**
 * Restart the proxy service in place. Exists for the launch-time credential probe: after a
 * probe-triggered re-login rewrites the credential file, the RUNNING proxy must observe it before the
 * re-probe — whether the vendor binary hot-reloads its auth dir is fork behavior we cannot verify, so
 * an explicit restart removes the assumption. No mount guard: callers reach this only after a
 * successful `composeUp`, and a restart re-executes the same compose file without recreating sources.
 */
export async function composeRestartProxy(rt: ContainerRuntime, opts: { readonly timeoutMs?: number } = {}): Promise<Result<void, PostgresError>> {
    const { code, stderr } = await capture(rt, composeArgs(["restart", PROXY_CONTAINER_NAME]), opts);
    if (code !== 0) {
        return err({
            type: "container_start_failed",
            message: `Failed to restart the proxy container.${stderr ? `\n  ${stderr.trim()}` : ""}`,
        });
    }
    return ok(undefined);
}

/**
 * Whether the proxy container is currently running. Asks the ENGINE directly (`ps`, not compose):
 * callers need this answer in states where the compose file may not exist yet — setup's auth step
 * runs before this invocation regenerates the file — and `ps` is compose-file-free. The engine's
 * `name=` filter is a substring match, so the verdict requires an exact line match on the reported
 * names. Exists for the fresh-login flows: a running proxy loads credentials only at boot (host
 * writes to the mounted auth dir never reach its file watcher), so a login that lands while one is
 * serving must know whether there is a container to bounce.
 */
export async function composeProxyRunning(rt: ContainerRuntime, opts: { readonly timeoutMs?: number } = {}): Promise<Result<boolean, PostgresError>> {
    const { code, stdout, stderr } = await capture(
        rt,
        ["ps", "--filter", `name=${PROXY_CONTAINER_NAME}`, "--filter", "status=running", "--format", "{{.Names}}"],
        opts,
    );
    if (code !== 0) {
        return err({
            type: "runtime_not_ready",
            message: `Could not read the proxy container state.${stderr ? `\n  ${stderr.trim()}` : ""}`,
        });
    }
    return ok(stdout.split("\n").some((line) => line.trim() === PROXY_CONTAINER_NAME));
}

/** Pull all images in the compose file. */
export async function composePull(rt: ContainerRuntime): Promise<Result<void, PostgresError>> {
    const { code, stderr } = await capture(rt, composeArgs(["pull"]));
    if (code !== 0) {
        return err({
            type: "image_pull_failed",
            image: `${PROXY_IMAGE}, ${SEARXNG_IMAGE}, ${DEFAULT_IMAGE}`,
            message: `Failed to pull images via compose.${stderr ? `\n  ${stderr.trim()}` : ""}`,
        });
    }
    return ok(undefined);
}

/**
 * Pull all images in the compose file with inherited stdio so the user sees progress.
 * Used on the TUI launch path where silent buffering would make the app appear to hang.
 */
export async function composePullInteractive(rt: ContainerRuntime): Promise<Result<void, PostgresError>> {
    const code = await inherit(rt, composeArgs(["pull"]));
    if (code !== 0) {
        return err({
            type: "image_pull_failed",
            image: `${PROXY_IMAGE}, ${SEARXNG_IMAGE}, ${DEFAULT_IMAGE}`,
            message: `Failed to pull images via compose. Run \`${rt.bin} compose -f ${env.composeFilePath} pull\` manually.`,
        });
    }
    return ok(undefined);
}

/** The images of the compose file for `mode` that the engine does not hold. `compose up` pulls each one with no report. */
export async function composeMissingImages(
    rt: ContainerRuntime,
    mode: ConnectionMode,
    opts: { readonly timeoutMs?: number } = {},
): Promise<Result<string[], PostgresError>> {
    // Only the images the compose file for this mode actually defines: the proxy is cliproxy-only;
    // Postgres and SearXNG are mode-independent.
    const images = mode === "cliproxy" ? [PROXY_IMAGE, SEARXNG_IMAGE, DEFAULT_IMAGE] : [SEARXNG_IMAGE, DEFAULT_IMAGE];
    const reads = await Promise.all(images.map(async (image) => ({ image, ...(await capture(rt, ["image", "inspect", image], opts)) })));
    const unanswered = reads.find((read) => read.code === CAPTURE_TIMEOUT_CODE);
    if (unanswered !== undefined) return err({ type: "runtime_not_ready", message: `Could not read the images of the stack.\n  ${unanswered.stderr.trim()}` });
    return ok(reads.filter((read) => read.code !== 0).map((read) => read.image));
}

/**
 * Pull any compose images that are not already present locally. Skips the network round-trip entirely when
 * every image is cached.
 *
 * `onProgress` runs at the start of a pull, with 0 bytes and no total. When the engine socket resolves, each
 * missing image pulls through the engine API, so `onProgress` gets the summed moved bytes, and the summed total
 * once each size is known. Else (a stopped Podman machine, a remote Docker daemon) the pull is `compose pull`
 * with inherited stdio, and `onProgress` runs no more.
 *
 * An error event, or a broken stream, of the engine fails the pull. An engine that cannot start the pull,
 * and an image that the engine does not hold under its compose reference after a completed pull, go to
 * `compose pull`: the step must end with every image under its compose reference, or `compose up` pulls
 * again with no report. The fallback reports no more progress.
 */
export async function composePullIfMissing(
    rt: ContainerRuntime,
    mode: ConnectionMode,
    onProgress: (progress: BootPullProgress) => void,
): Promise<Result<void, PostgresError>> {
    const read = await composeMissingImages(rt, mode);
    if (read.isErr()) return err(read.error);
    const missing = read.value;
    if (missing.length === 0) return ok(undefined);

    console.log("  Pulling container images (this may take a moment)…");
    const pulled = await pullMissingImages(rt, missing, onProgress);
    console.log(pulled.isOk() ? "  Container images are ready." : "  The pull of the container images failed.");
    return pulled;
}

/** The pull of the missing images: through the engine API when a socket resolves, else `compose pull`. */
async function pullMissingImages(
    rt: ContainerRuntime,
    missing: string[],
    onProgress: (progress: BootPullProgress) => void,
): Promise<Result<void, PostgresError>> {
    const moved = new Map<string, number>();
    let totalBytes: number | null = null;
    let pulling = true;
    const report = (): void => {
        if (pulling) onProgress({ doneBytes: [...moved.values()].reduce((sum, bytes) => sum + bytes, 0), totalBytes });
    };
    // A client shows the pull from its start, before the socket, the sizes, and the first byte.
    report();
    const socket = await resolveEngineApiSocket(rt);
    if (socket === undefined) return composePullInteractive(rt);

    // The sizes come from a `manifest inspect` of each image, which can take seconds, thus the pull does not wait for
    // them. A size that comes after the end of the pull reports nothing. The total is only a readout, thus a fault of
    // the read or of `onProgress` costs the total and never the pull. A read that outlives the pull ends at its deadline,
    // and a command that exits when its event loop drains waits for it.
    void Promise.all(missing.map((image) => resolveImageTotalBytes(rt, image)))
        .then((sizes) => {
            if (!sizes.every((size) => size !== null)) return;
            totalBytes = sizes.reduce<number>((sum, size) => sum + size, 0);
            report();
        })
        .catch((cause: unknown) => getLogger("compose").warn({ err: cause }, "the total of the image pull could not be reported"));
    // Every pull settles before the outcome is read, so no pull reports after the gate moved on.
    const results = await Promise.all(
        missing.map(async (image) => ({
            image,
            outcome: await pullImageThroughEngine(socket, image, (progress) => {
                moved.set(image, progress.doneBytes);
                report();
            }),
        })),
    ).finally(() => {
        pulling = false;
    });

    for (const { image, outcome } of results) {
        if (outcome.kind === "failed") return err({ type: "image_pull_failed", image, message: `Failed to pull ${image}: ${outcome.message}` });
    }
    if (results.some(({ outcome }) => outcome.kind === "unavailable")) return composePullInteractive(rt);

    const heldNow = await Promise.all(missing.map(async (image) => (await capture(rt, ["image", "inspect", image])).code === 0));
    if (!heldNow.every(Boolean)) return composePullInteractive(rt);
    return ok(undefined);
}

/** Stop and remove all compose-managed containers and the shared network. */
export async function composeDown(rt: ContainerRuntime): Promise<Result<void, PostgresError>> {
    const conflict = composeFileConflict();
    if (conflict !== null) return err({ type: "data_root_conflict", message: conflict });
    const { code, stderr } = await capture(rt, composeArgs(["down"]));
    if (code !== 0) {
        return err({
            type: "container_stop_failed",
            message: `Failed to stop containers via compose.${stderr ? `\n  ${stderr.trim()}` : ""}`,
        });
    }
    return ok(undefined);
}

/**
 * Remove the named Postgres volume through the ENGINE, by its explicit name ({@link POSTGRES_VOLUME_NAME}).
 * Exists for `inflexa down --delete-data`, and the caller runs it AFTER {@link composeDown}: the engine
 * refuses to remove a volume that a container still uses.
 *
 * Not `compose down -v`: that reads the compose file on disk, and `inflexa down` never writes that file,
 * so a missing file or one from an earlier build would hide the volume from it.
 *
 * Absence is the normal condition, not an error — every host that is not Windows has no such volume, and
 * a Windows host has none before its first `up`. `volume inspect` answers that first, because the exit
 * of `volume rm` on a missing volume differs between the engines. This also lets `down` call the function
 * on every platform with no branch of its own.
 */
export async function removePostgresVolume(rt: ContainerRuntime): Promise<Result<"removed" | "absent", { type: "volume_remove_failed"; message: string }>> {
    const inspected = await capture(rt, ["volume", "inspect", POSTGRES_VOLUME_NAME]);
    if (inspected.code !== 0) return ok("absent");

    const { code, stderr } = await capture(rt, ["volume", "rm", POSTGRES_VOLUME_NAME]);
    if (code !== 0) {
        return err({
            type: "volume_remove_failed",
            message: `Could not remove the Postgres volume ${POSTGRES_VOLUME_NAME}.${stderr ? `\n  ${stderr.trim()}` : ""}\n  Remove it with \`${rt.bin} volume rm ${POSTGRES_VOLUME_NAME}\`.`,
        });
    }
    return ok("removed");
}

/** Check whether the compose subcommand is available for this runtime. */
export async function composeAvailable(rt: ContainerRuntime): Promise<boolean> {
    const { code } = await capture(rt, ["compose", "version"]);
    return code === 0;
}

/**
 * Why `<runtime> compose` is missing, and the package that gives it.
 *
 * Only Compose v2 runs the generated file. The standalone `docker-compose` v1 refuses the top-level `name:`
 * key, because its schema (1.29.2, the last release) does not allow it. The file needs that key: it fixes the
 * project name, by which `up` and `down` find the stack. Thus a v1 binary on the PATH is named, but it is
 * not used.
 */
export function composeMissingMessage(rt: ContainerRuntime, which: (bin: string) => string | null = Bun.which): string {
    const install =
        rt.id === "docker"
            ? "Install the Docker Compose v2 plugin: the `docker-compose-plugin` package from the Docker repository, or `docker-compose-v2` on Ubuntu. " +
              "Docker Desktop includes it. See https://docs.docker.com/compose/install/linux/"
            : "Install `podman-compose`, or the Docker Compose v2 plugin (`docker-compose-plugin`), which `podman compose` runs.";
    const v1 = which("docker-compose") === null ? "" : " The `docker-compose` v1 command is on the PATH, but Inflexa needs Compose v2.";
    return `${rt.label} Compose (\`${rt.bin} compose\`) is not available.${v1}\n  ${install}\n  Then re-run.`;
}
