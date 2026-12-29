import { err, ok, Result, ResultAsync } from "neverthrow";
import { z } from "zod";

import type { ReaderStartingDetails, ReaderUnavailableReason } from "../../api/reader.ts";
import { messageOf } from "../../lib/cause.ts";
import { selectedRuntime } from "../../lib/config.ts";
import {
    capture,
    ENGINE_QUERY_TIMEOUT_MS,
    engineCapacity,
    ensureReady,
    resolveImageTotalBytes,
    runtimes,
    stream,
    type ContainerRuntime,
} from "../../lib/container.ts";
import { env, LOOPBACK_HOST } from "../../lib/env.ts";
import { getLogger } from "../../lib/log.ts";
import { present } from "../../lib/present.ts";
import { sleepUntilAbort } from "../../lib/timer.ts";

/** The container of the data reader. The name is its one handle: a start, the stop of the server, and `inflexa down` remove it by the name. */
export const READER_CONTAINER_NAME = `${env.stackName}-reader`;

// The digest is of the multi-platform index. A new image must know the setting HOST, which {@link readerRunArgs} gives for the host network.
const DATA_READER_IMAGE = "ghcr.io/inflexa-ai/data-reader:20261228-9420ad0@sha256:5786c7eb643b2211f0b6149507400322e0a17c9cfa9e8875a4b64cc41e4919ef";

/**
 * Whether the reader knows the read `aggregate`, which the questions of an agent need. {@link DATA_READER_IMAGE} does not know it, thus
 * each question would fail. Remove this constant with the pin of an image that knows it.
 */
export const READER_HAS_AGGREGATE = env.dataReaderImage !== undefined;

const READER_PORT = 8080;
const READER_MEMORY_GB = 4;
const READER_PIDS_LIMIT = 4096;
const READY_LIMIT_MS = 30_000;
const READY_POLL_MS = 100;
/** How long an ended download can go on before its process is killed. */
const PULL_KILL_MS = 2_000;

/** Why no reader runs. */
export type ReaderFault = {
    readonly reason: ReaderUnavailableReason;
    /** Text for the person, with the remedy when one exists. */
    readonly message: string;
};

/**
 * How the container and this machine reach each other. In `bridge`, the engine publishes the port of the reader. In `host`, the
 * reader binds `port` of the machine itself.
 */
export type ReaderNetwork = { readonly kind: "bridge" } | { readonly kind: "host"; readonly port: number };

/** The name of this machine inside the container. The reader compares it as text, thus each address of a file uses the same one. */
export function storageHost(network: ReaderNetwork): string {
    return network.kind === "bridge" ? "host.docker.internal" : LOOPBACK_HOST;
}

/** The arguments that start the reader with no right on the machine: no mount, no capability, a read-only root, and a port on loopback only. */
export function readerRunArgs(image: string, network: ReaderNetwork, storagePort: number, memoryGb: number): string[] {
    return [
        "run",
        "--detach",
        "--pull=never",
        "--name",
        READER_CONTAINER_NAME,
        "--read-only",
        "--tmpfs",
        // Podman sets no `noexec` by itself.
        "/tmp:rw,noexec,nosuid,nodev",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        `${memoryGb}g`,
        // Without it, Docker adds as much swap as memory.
        "--memory-swap",
        `${memoryGb}g`,
        "--pids-limit",
        String(READER_PIDS_LIMIT),
        ...(network.kind === "bridge"
            ? ["--publish", `${LOOPBACK_HOST}::${READER_PORT}`]
            : ["--network", "host", "--env", `HOST=${LOOPBACK_HOST}`, "--env", `PORT=${network.port}`]),
        "--env",
        "LOCK=required",
        "--env",
        `GRANT_KEYS_URL=http://${storageHost(network)}:${storagePort}/keys`,
        image,
    ];
}

/** Gets each step of a start. */
export type OnReaderStep = (step: ReaderStartingDetails) => void;

/** A reader that answers. */
export type RunningReader = {
    /** `http://127.0.0.1:<port>`, from this process. */
    readonly baseUrl: string;
    /** The origin of the file listener, from the container. */
    readonly storageOrigin: string;
};

/** A port of 127.0.0.1 that is free now. Another process can take it before the container binds it, and the start then fails. */
function freePort(): Result<number, unknown> {
    return Result.fromThrowable(
        () => {
            const server = Bun.serve({ hostname: LOOPBACK_HOST, port: 0, fetch: () => new Response() });
            // Bun types the port as optional for a listener on a Unix socket. A closed listener gives port 0.
            const port = present(server.port, "the port of a TCP listener");
            void server.stop(true);
            return port;
        },
        (cause) => cause,
    )();
}

function startFailed(message: string): Result<never, ReaderFault> {
    return err({ reason: "start_failed", message });
}

async function readerNetwork(rt: ContainerRuntime): Promise<Result<ReaderNetwork, ReaderFault>> {
    if (process.platform !== "linux") return ok({ kind: "bridge" });
    const info = await capture(rt, ["info", "--format", "{{.OperatingSystem}}"], { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
    // Docker Desktop runs in a VM on Linux too. Podman has no such field, and its engine on Linux has no VM.
    if (info.code === 0 && info.stdout.trim() === "Docker Desktop") return ok({ kind: "bridge" });
    // Without a VM, a container in a bridge network does not reach 127.0.0.1 of the machine.
    return freePort().match(
        (port) => ok({ kind: "host", port }),
        (cause) => startFailed(`No port is free for the data reader: ${messageOf(cause)}`),
    );
}

async function publishedPort(rt: ContainerRuntime): Promise<string | null> {
    const { code, stdout } = await capture(rt, ["port", READER_CONTAINER_NAME, String(READER_PORT)], { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
    const address = stdout.trim().split("\n")[0] ?? "";
    return code === 0 && address.startsWith(`${LOOPBACK_HOST}:`) ? address : null;
}

/**
 * Wait until the reader answers. It listens only after its first decoder ran, thus an answer means ready. In the host
 * network another process can hold the port. The reader logs each read, thus only a line in the log of the container proves that
 * the answer is of the reader.
 */
async function waitUntilReady(rt: ContainerRuntime, baseUrl: string, signal: AbortSignal): Promise<Result<void, ReaderFault>> {
    const deadline = Date.now() + READY_LIMIT_MS;
    while (!signal.aborted && Date.now() < deadline) {
        const answered = await fetch(`${baseUrl}/read`, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
        }).then(
            (response) => {
                response.body?.cancel().catch(() => undefined);
                return true;
            },
            () => false,
        );
        if (answered && (await readerLogs(rt)).split("\n").some((line) => JSON.parseWith(line, readLineSchema) !== null)) return ok(undefined);
        const state = await capture(rt, ["container", "inspect", "--format", "{{.State.Running}}", READER_CONTAINER_NAME], {
            timeoutMs: ENGINE_QUERY_TIMEOUT_MS,
        });
        if (state.code !== 0 || state.stdout.trim() !== "true") break;
        await sleepUntilAbort(READY_POLL_MS, signal);
    }
    if (signal.aborted) return startFailed("The server stops.");
    getLogger("reader").error({ logs: await readerLogs(rt) }, "the data reader did not start");
    return startFailed("The data reader did not start. The server log has its output.");
}

/** The log line of a read. */
const readLineSchema = z.looseObject({ result: z.string(), total_ms: z.number() });

async function readerLogs(rt: ContainerRuntime): Promise<string> {
    const { stdout, stderr } = await capture(rt, ["logs", "--tail", "20", READER_CONTAINER_NAME], { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
    return `${stdout}${stderr}`;
}

async function removeByName(rt: ContainerRuntime): Promise<void> {
    await capture(rt, ["rm", "--force", READER_CONTAINER_NAME], { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
}

/** The read of the size of the image that runs. A download after a failed one joins it, thus at most one read runs. */
let sizeRead: Promise<number | null> | null = null;

/** Download the image. The size comes from the registry while the download runs, thus it costs the download no time. */
async function pull(rt: ContainerRuntime, image: string, signal: AbortSignal, onStep: OnReaderStep): Promise<Result<void, ReaderFault>> {
    let pulling = true;
    onStep({ reason: "download" });
    sizeRead ??= resolveImageTotalBytes(rt, image).finally(() => {
        sizeRead = null;
    });
    sizeRead
        .then((bytes) => {
            if (pulling && bytes !== null) onStep({ reason: "download", bytes });
        })
        .catch((cause: unknown) => getLogger("reader").warn({ err: cause }, "could not tell the size of the data reader"));
    const pulled = await stream(rt, ["pull", image], () => undefined, signal, PULL_KILL_MS).finally(() => {
        pulling = false;
    });
    if (pulled.code !== 0) return startFailed(`Could not download the data reader (${image}).\n  ${pulled.stderr.trim()}`);
    onStep({ reason: "start" });
    return ok(undefined);
}

async function start(
    rt: ContainerRuntime,
    image: string,
    storagePort: number,
    signal: AbortSignal,
    onStep: OnReaderStep,
): Promise<Result<RunningReader, ReaderFault>> {
    const network = await readerNetwork(rt);
    if (network.isErr()) return err(network.error);

    const held = await capture(rt, ["image", "inspect", image], { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
    if (held.code !== 0) {
        const pulled = await pull(rt, image, signal, onStep);
        if (pulled.isErr()) return err(pulled.error);
    }

    const memoryGb = Math.min(READER_MEMORY_GB, (await engineCapacity(rt))?.memoryGb ?? READER_MEMORY_GB);
    // A later start can hold the name by now, thus a start that ended removes nothing.
    if (signal.aborted) return startFailed("The start of the data reader ended.");
    await removeByName(rt);
    const run = await capture(rt, readerRunArgs(image, network.value, storagePort, memoryGb), { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
    const started =
        run.code === 0
            ? await reach(rt, network.value, storagePort, signal)
            : startFailed(`${rt.label} did not start the data reader.\n  ${run.stderr.trim()}`);
    // A failed `run` can leave a container too, for example one whose port did not bind.
    if (started.isErr()) await removeByName(rt);
    return started;
}

async function reach(rt: ContainerRuntime, network: ReaderNetwork, storagePort: number, signal: AbortSignal): Promise<Result<RunningReader, ReaderFault>> {
    const address = network.kind === "host" ? `${LOOPBACK_HOST}:${network.port}` : await publishedPort(rt);
    if (address === null) return startFailed(`${rt.label} published no loopback port for the data reader.`);
    const baseUrl = `http://${address}`;
    return (await waitUntilReady(rt, baseUrl, signal)).map(() => ({ baseUrl, storageOrigin: `http://${storageHost(network)}:${storagePort}` }));
}

/**
 * Start the reader, in the place of a container that has its name, and wait until it answers. The reader gets the public key and
 * the files from the listener at `storagePort` of 127.0.0.1. An abort ends the download and the wait, and a server that stops then removes
 * the container. `onStep` runs at the start and at the end of a download, and when its size is known.
 */
export async function startReaderContainer(storagePort: number, signal: AbortSignal, onStep: OnReaderStep): Promise<Result<RunningReader, ReaderFault>> {
    const image = env.dataReaderImage ?? DATA_READER_IMAGE;
    const rt = selectedRuntime();
    if (rt === null) return err({ reason: "no_engine", message: runtimes.docker.notFoundHint });
    const ready = await ResultAsync.fromPromise(ensureReady(rt), messageOf);
    if (ready.isErr()) return startFailed(ready.error);
    if (ready.value.isErr()) {
        const { reason, message } = ready.value.error;
        switch (reason) {
            case "not_installed":
                return err({ reason: "no_engine", message });
            case "not_running":
                return err({ reason: "engine_stopped", message });
            case "denied":
                return startFailed(message);
            default: {
                const exhaustive: never = reason;
                throw new Error(`unhandled engine fault: ${JSON.stringify(exhaustive)}`);
            }
        }
    }
    return ResultAsync.fromPromise(start(rt, image, storagePort, signal, onStep), messageOf).match(
        (started) => started,
        (message) => startFailed(message),
    );
}

/** Remove the container of the reader. An absent container is the normal case, and a failure has no one to tell. */
export async function removeReaderContainer(rt: ContainerRuntime | null = selectedRuntime()): Promise<void> {
    if (rt === null) return;
    await removeByName(rt).catch((cause: unknown) => getLogger("reader").warn({ err: cause }, "could not remove the data reader"));
}
