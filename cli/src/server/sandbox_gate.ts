import { existsSync } from "node:fs";
import { join } from "node:path";

import { FARM_LOCK_FILE } from "@inflexa-ai/harness";
import { ResultAsync } from "neverthrow";

import type { MachineSandboxReadiness, SandboxDownloadBytes } from "../api/machine.ts";
import type { SandboxImageReadiness, SandboxReadiness, StoreContentState } from "../api/runs.ts";
import { describeCause } from "../lib/cause.ts";
import { resolveRuntime } from "../lib/config.ts";
import { CAPTURE_TIMEOUT_CODE, capture, ENGINE_QUERY_TIMEOUT_MS, resolveImageTotalBytes } from "../lib/container.ts";
import { env } from "../lib/env.ts";
import {
    analysisFarmPath,
    catalogFarmPath,
    peekFarmCompositionFailure,
    takeFarmCompositionFailure,
    type FarmCompositionFailure,
} from "../modules/libs/composition.ts";
import { isPublishedSandboxImage } from "../modules/libs/images.ts";
import { configuredSandboxImage } from "../modules/libs/pull.ts";
import { catalogDownloadBytes, inspectStoreContent } from "../modules/libs/store_download.ts";
import { readTransferReports, type TransferReport } from "../modules/libs/transfers.ts";
import type { TransferKind } from "../types/store.ts";

/** The first line of a multi-line message, so a hint with its remedy stays one line. */
function firstLine(text: string): string {
    return text.split("\n", 1)[0] ?? text;
}

/** The state of the configured sandbox image in the container engine, with no pull. */
async function imageReadiness(image: string): Promise<SandboxImageReadiness> {
    // A readiness read changes no state, thus the runtime is resolved and never pinned to the configuration.
    const engine = await resolveRuntime();
    if (engine.isErr()) return { state: "engine_error", image, message: firstLine(engine.error.message) };
    const inspected = await ResultAsync.fromPromise(
        capture(engine.value.runtime, ["image", "inspect", image], { timeoutMs: ENGINE_QUERY_TIMEOUT_MS }),
        (cause) => cause,
    );
    if (inspected.isErr()) return { state: "engine_error", image, message: `The container engine is not reachable (${describeCause(inspected.error)}).` };
    if (inspected.value.code === CAPTURE_TIMEOUT_CODE)
        return { state: "engine_error", image, message: "The container engine does not answer. Restart it, then try again." };
    if (inspected.value.code === 0) return { state: "present", image };
    return isPublishedSandboxImage(image) ? { state: "absent", image } : { state: "custom", image };
}

/** The wait before a size that the registry did not give is read again. A status poll must not read it at each poll. */
const SIZE_RETRY_MS = 60_000;

/** The limit of one read of the package store manifest. */
const STORE_SIZE_TIMEOUT_MS = 30_000;

/** The readers of {@link downloadSizes}, and its clock. */
export type DownloadSizeReaders = {
    readonly image: (image: string) => Promise<number | null>;
    readonly store: () => Promise<number | null>;
    readonly now: () => number;
};

/**
 * The download sizes of the parts of the sandbox that the machine does not hold, read in the background: a published
 * image that is absent, and a store that is not complete. A present part, and a custom image that no registry holds,
 * read nothing. A read needs the network and can take seconds, thus a call never waits: it gives the sizes known now,
 * and starts a read of each size that is not known. A size that was read stays for the life of the process. A read
 * that gave nothing starts again at most once each {@link SIZE_RETRY_MS}.
 */
export function downloadSizes(readers: DownloadSizeReaders): (image: SandboxImageReadiness, store: StoreContentState) => SandboxDownloadBytes {
    const kept = new Map<string, { value: number | null; reading: boolean; readAt: number }>();
    const sizeOf = (key: string, read: () => Promise<number | null>): number | null => {
        const entry = kept.get(key);
        if (entry !== undefined && (entry.value !== null || entry.reading || readers.now() - entry.readAt < SIZE_RETRY_MS)) return entry.value;
        const reading = { value: null, reading: true, readAt: readers.now() };
        kept.set(key, reading);
        // A read never rejects by contract. A fault is the same as a registry that does not answer.
        void read()
            .catch(() => null)
            .then((value) => kept.set(key, { value, reading: false, readAt: readers.now() }));
        return null;
    };
    return (image, store) => ({
        image: image.state === "absent" ? sizeOf(`image ${image.image}`, () => readers.image(image.image)) : null,
        store: storeComplete(store) ? null : sizeOf("store", readers.store),
    });
}

/** What the readiness reads of the gate read from the machine. Tests replace each one. */
export type SandboxReadinessOpts = {
    readonly imageReadiness: (image: string) => Promise<SandboxImageReadiness>;
    readonly inspectStoreContent: (storeRoot: string) => Promise<StoreContentState>;
};

/** The production {@link SandboxReadinessOpts}. */
export const DEFAULT_SANDBOX_READINESS_OPTS: SandboxReadinessOpts = { imageReadiness, inspectStoreContent };

/** What {@link readMachineSandboxReadiness} reads: the reads of the gate, and the download sizes. Tests replace each one. */
export type MachineSandboxReadinessOpts = SandboxReadinessOpts & {
    readonly downloadBytes: (image: SandboxImageReadiness, store: StoreContentState) => SandboxDownloadBytes;
};

/** The production {@link MachineSandboxReadinessOpts}. Its size reads are kept for the life of the process. */
export const DEFAULT_MACHINE_SANDBOX_READINESS_OPTS: MachineSandboxReadinessOpts = {
    ...DEFAULT_SANDBOX_READINESS_OPTS,
    downloadBytes: downloadSizes({
        image: async (image) => {
            const engine = await resolveRuntime();
            return engine.isErr() ? null : resolveImageTotalBytes(engine.value.runtime, image);
        },
        store: () => catalogDownloadBytes((input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(STORE_SIZE_TIMEOUT_MS) })),
        now: () => Date.now(),
    }),
};

/**
 * The parts of the sandbox readiness that do not depend on an analysis: the engine inspect of the image, the
 * store content, and the catalog farm. It reads no farm failure record, thus it cannot clear one.
 */
async function readMachineSandboxParts(opts: SandboxReadinessOpts): Promise<Omit<MachineSandboxReadiness, "downloadBytes">> {
    const storeRoot = env.packageStoreDir;
    const [image, store] = await Promise.all([opts.imageReadiness(configuredSandboxImage()), opts.inspectStoreContent(storeRoot)]);
    return { image, store, catalogFarmPresent: existsSync(join(catalogFarmPath(storeRoot), FARM_LOCK_FILE)) };
}

/**
 * The body of `GET /api/v1/sandbox`: the parts of the sandbox readiness that do not depend on an analysis, and the
 * download size of each part that the machine does not hold. Only the status routes read it. A profile gate reads
 * no size.
 */
export async function readMachineSandboxReadiness(
    opts: MachineSandboxReadinessOpts = DEFAULT_MACHINE_SANDBOX_READINESS_OPTS,
): Promise<MachineSandboxReadiness> {
    const parts = await readMachineSandboxParts(opts);
    return { ...parts, downloadBytes: opts.downloadBytes(parts.image, parts.store) };
}

/**
 * The verdict of the machine for a sandbox of the analysis: {@link readMachineSandboxParts} and the farm of
 * the analysis. The read changes no state: it reports a recorded farm-composition failure and leaves the record
 * for the gate.
 */
export async function readSandboxReadiness(analysisId: string, opts: SandboxReadinessOpts = DEFAULT_SANDBOX_READINESS_OPTS): Promise<SandboxReadiness> {
    const { image, store, catalogFarmPresent } = await readMachineSandboxParts(opts);
    return {
        image,
        store,
        farm: {
            present: existsSync(join(analysisFarmPath(env.packageStoreDir, analysisId), FARM_LOCK_FILE)),
            catalogPresent: catalogFarmPresent,
            failure: peekFarmCompositionFailure(analysisId)?.reason ?? null,
        },
    };
}

/** What {@link sandboxRefusal} reads. Tests replace each one. */
export type SandboxGateOpts = {
    readonly transfers: () => readonly TransferReport[];
    /** The verdict of the machine for the farm with the id. */
    readonly readiness: (farmId: string) => Promise<SandboxReadiness>;
    /** The recorded failure of the farm. A gate of an act of a person takes it. A gate of the background reads it and leaves it. */
    readonly readFarmFailure: (farmId: string) => FarmCompositionFailure | null;
};

/** The {@link SandboxGateOpts} of a profile that a person started: an attach or a refresh of a source. */
export const DEFAULT_SANDBOX_GATE_OPTS: SandboxGateOpts = {
    transfers: readTransferReports,
    readiness: readSandboxReadiness,
    readFarmFailure: takeFarmCompositionFailure,
};

/**
 * The {@link SandboxGateOpts} of a profile that the server starts with no act of a person: a chat open, a retry
 * after a refusal, and the start sweep. No person sees its refusal, thus it leaves a recorded farm failure in place,
 * and the next profile that a person starts names it.
 */
export const BACKGROUND_SANDBOX_GATE_OPTS: SandboxGateOpts = { ...DEFAULT_SANDBOX_GATE_OPTS, readFarmFailure: peekFarmCompositionFailure };

const TRANSFER_IN_FLIGHT = "A sandbox download is in flight. Run `inflexa sandbox status` to watch it, then try again when it ends.";

/** True for the transfer of `kind` while a child holds it. */
function liveTransfer(transfers: readonly TransferReport[], kind: TransferKind): boolean {
    return transfers.some((report) => report.kind === kind && report.live);
}

/**
 * Why the profile of a source cannot start a sandbox now, or `null` when it can. The trigger of a profile asks this
 * first. The refusal is one line for a person, with the command that repairs the machine. The farm is the farm of
 * the source in the channel.
 *
 * A live transfer refuses only when it changes what a sandbox mounts, or when the part that it brings is not
 * complete yet. A catalog transfer in its `unpacking` phase merges into the store root, thus it refuses before the
 * machine is read. A download phase writes only the blob cache, and an image pull swaps the tag only at its end,
 * thus each serves a sandbox over a complete store and image.
 */
export async function sandboxRefusal(farmId: string, opts: SandboxGateOpts = DEFAULT_SANDBOX_GATE_OPTS): Promise<string | null> {
    const transfers = opts.transfers();
    if (transfers.some(mergesIntoStore)) return TRANSFER_IN_FLIGHT;
    const machine = await opts.readiness(farmId);
    const farmFailure = opts.readFarmFailure(farmId)?.reason ?? null;
    return machineRefusal({ ...machine, farm: { ...machine.farm, failure: farmFailure } }, transfers);
}

/**
 * The refusal of the machine verdict, or `null`. The filesystem and the engine decide usability, never a transfer
 * row: a store that `inflexa store add` built has no catalog receipt and serves a sandbox. The row of the kind gives
 * only the reason of a refusal.
 */
function machineRefusal(machine: SandboxReadiness, transfers: readonly TransferReport[]): string | null {
    const image = machine.image;
    switch (image.state) {
        case "present":
            break;
        case "engine_error":
            return image.message;
        case "custom":
            return `Sandbox image "${image.image}" is not present, and it is not the published image, thus no registry can supply it. Build it, or set the published image and run \`inflexa sandbox pull\`.`;
        case "absent":
            if (liveTransfer(transfers, "runtime_image")) return TRANSFER_IN_FLIGHT;
            return `The sandbox image is not installed.${failureDetail(transfers, "runtime_image")} Run \`inflexa sandbox pull\` to download it.`;
        default: {
            const exhaustive: never = image;
            throw new Error(`unhandled image state: ${JSON.stringify(exhaustive)}`);
        }
    }

    const content = machine.store;
    if (!storeComplete(content)) {
        if (liveTransfer(transfers, "catalog")) return TRANSFER_IN_FLIGHT;
        const catalog = transfers.find((report) => report.kind === "catalog")?.state;
        const reason =
            catalog === "declined"
                ? "The package store was declined at setup, and the sandbox of a profile needs it."
                : catalog === "canceled"
                  ? "You stopped the package-store download, and the sandbox of a profile needs it."
                  : `The package store is ${content === "missing" ? "not installed" : "incomplete"}.${failureDetail(transfers, "catalog")}`;
        return `${reason} Run \`inflexa store download\` to obtain it.`;
    }

    const failure = machine.farm.failure;
    if (failure !== null) {
        return `The package farm of the profile could not be composed: ${failure}. Run \`inflexa store ls\` to see the store, then try again.`;
    }
    return null;
}

/** The first line of the recorded reason of a failed transfer of `kind`, with a leading space, or an empty string. */
function failureDetail(transfers: readonly TransferReport[], kind: TransferKind): string {
    const report = transfers.find((entry) => entry.kind === kind);
    return report?.state === "failed" && report.row?.message ? ` ${firstLine(report.row.message)}` : "";
}

/** A catalog transfer in its `unpacking` phase merges into the store root, thus no sandbox can start under it. */
function mergesIntoStore(report: TransferReport): boolean {
    return report.kind === "catalog" && report.live && report.row?.phase === "unpacking";
}

function storeComplete(content: StoreContentState): boolean {
    return content === "installed" || content === "local";
}

/**
 * The live transfers that hold a profile now: a catalog transfer that
 * merges into the store, an image pull over an absent image, and a catalog transfer over an incomplete store. The
 * TUI holds a profile drive only for these. The read inspects the image and the store only for a live transfer
 * that needs it, thus a poll with no transfer reads nothing.
 */
export async function transfersHoldingSandbox(
    transfers: readonly TransferReport[],
    opts: SandboxReadinessOpts = DEFAULT_SANDBOX_READINESS_OPTS,
): Promise<TransferKind[]> {
    const live = transfers.filter((report) => report.live && !mergesIntoStore(report));
    const image = live.some((report) => report.kind === "runtime_image") ? await opts.imageReadiness(configuredSandboxImage()) : undefined;
    const store = live.some((report) => report.kind === "catalog") ? await opts.inspectStoreContent(env.packageStoreDir) : undefined;
    return transfers
        .filter(
            (report) =>
                mergesIntoStore(report) ||
                (report.live && report.kind === "runtime_image" && image?.state === "absent") ||
                (report.live && report.kind === "catalog" && store !== undefined && !storeComplete(store)),
        )
        .map((report) => report.kind);
}
