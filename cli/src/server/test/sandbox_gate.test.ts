import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { randomUUIDv7 } from "bun";
import { FARM_LOCK_FILE } from "@inflexa-ai/harness";
import { ok } from "neverthrow";

import type { SandboxImageReadiness, SandboxReadiness, StoreContentState } from "../../api/runs.ts";
import { env } from "../../lib/env.ts";
import { catalogFarmPath, composeFullFarm, takeFarmCompositionFailure } from "../../modules/libs/composition.ts";
import { assertTestSandbox } from "../../test_support/sandbox.ts";
import type { TransferReport } from "../../modules/libs/transfers.ts";
import type { TransferKind, TransferPhase, TransferStatus } from "../../types/store.ts";
import {
    INPUT_DRIFT_SANDBOX_GATE_OPTS,
    downloadSizes,
    readMachineSandboxReadiness,
    type DownloadSizeReaders,
    type MachineSandboxReadinessOpts,
    readSandboxReadiness,
    sandboxRefusal,
    transfersHoldingSandbox,
    type SandboxGateOpts,
    type SandboxReadinessOpts,
} from "../sandbox_gate.ts";
import { anyOf } from "../../test_support/matchers.ts";
import { present } from "../../lib/present.ts";

/** One transfer report as `readTransferReports` gives it, with everything else quiet. */
function report(
    kind: TransferKind,
    state: TransferStatus | null,
    live: boolean,
    message: string | null = null,
    phase: TransferPhase | null = null,
): TransferReport {
    const row =
        state === null
            ? null
            : {
                  id: kind,
                  createdAt: 0,
                  updatedAt: 0,
                  state,
                  bytesTransferred: 0,
                  totalBytes: null,
                  layersCompleted: 0,
                  totalLayers: null,
                  digest: null,
                  message,
                  holderPid: live ? 4242 : null,
                  phase,
              };
    return { kind, row, state, live, holderPid: live ? 4242 : null };
}

/** A machine with everything present. */
function machine(over: Partial<Omit<SandboxReadiness, "inputCount">> = {}): Omit<SandboxReadiness, "inputCount"> {
    return {
        image: { state: "present", image: "ghcr.io/inflexa-ai/sandbox-base:latest" },
        store: "installed",
        farm: { present: true, catalogPresent: true, failure: null },
        ...over,
    };
}

/** The gate over one input, no transfer, and a machine with everything present, unless `over` says different. */
function opts(over: Partial<SandboxGateOpts> = {}): SandboxGateOpts {
    return {
        inputCount: () => ok(1),
        transfers: () => [],
        readiness: () => Promise.resolve(machine()),
        readFarmFailure: takeFarmCompositionFailure,
        ...over,
    };
}

function unexpected(name: string): () => never {
    return () => {
        throw new Error(`the test did not expect a call of ${name}`);
    };
}

describe("sandboxRefusal", () => {
    test("a machine with the image and the store gives no refusal", async () => {
        expect(await sandboxRefusal("a1", opts())).toBeNull();
    });

    test("an analysis with no inputs needs no sandbox, thus it reads neither the transfers nor the machine", async () => {
        const gate = opts({ inputCount: () => ok(0), transfers: unexpected("transfers"), readiness: unexpected("readiness") });
        expect(await sandboxRefusal("a1", gate)).toBeNull();
    });

    test("a catalog transfer that unpacks refuses before the machine read, thus a recorded farm failure stays for the next check", async () => {
        const gate = opts({ transfers: () => [report("catalog", "running", true, null, "unpacking")], readiness: unexpected("readiness") });
        expect(await sandboxRefusal("a1", gate)).toContain("`inflexa sandbox status`");
    });

    test("a catalog transfer that downloads over a complete store and image gives no refusal", async () => {
        const gate = opts({ transfers: () => [report("catalog", "running", true, null, "download")] });
        expect(await sandboxRefusal("a1", gate)).toBeNull();
    });

    test("an image pull over a present image gives no refusal", async () => {
        const gate = opts({ transfers: () => [report("runtime_image", "running", true)] });
        expect(await sandboxRefusal("a1", gate)).toBeNull();
    });

    test("an image pull refuses with the watch command when the image is absent", async () => {
        const gate = opts({
            transfers: () => [report("runtime_image", "running", true)],
            readiness: () => Promise.resolve(machine({ image: { state: "absent", image: "ghcr.io/inflexa-ai/sandbox-base:latest" } })),
        });
        expect(await sandboxRefusal("a1", gate)).toContain("`inflexa sandbox status`");
    });

    test("a catalog transfer that downloads refuses with the watch command when the store is incomplete", async () => {
        const gate = opts({
            transfers: () => [report("catalog", "running", true, null, "download")],
            readiness: () => Promise.resolve(machine({ store: "incomplete" })),
        });
        expect(await sandboxRefusal("a1", gate)).toContain("`inflexa sandbox status`");
    });

    test("an absent image refuses with the pull command, and the reason of the failed row rides along", async () => {
        const gate = opts({
            transfers: () => [report("runtime_image", "failed", false, "The disk ran out.\nThe stack.")],
            readiness: () => Promise.resolve(machine({ image: { state: "absent", image: "ghcr.io/inflexa-ai/sandbox-base:latest" } })),
        });
        expect(await sandboxRefusal("a1", gate)).toBe("The sandbox image is not installed. The disk ran out. Run `inflexa sandbox pull` to download it.");
    });

    test("a missing store refuses with the download command, and a declined state says so", async () => {
        const gate = opts({ transfers: () => [report("catalog", "declined", false)], readiness: () => Promise.resolve(machine({ store: "missing" })) });
        expect(await sandboxRefusal("a1", gate)).toBe(
            "The package store was declined at setup, and the analysis sandbox needs it. Run `inflexa store download` to obtain it.",
        );
    });

    test("a locally built store passes, because the filesystem decides and not the row", async () => {
        const gate = opts({ transfers: () => [report("catalog", "canceled", false)], readiness: () => Promise.resolve(machine({ store: "local" })) });
        expect(await sandboxRefusal("a1", gate)).toBeNull();
    });

    test("a recorded farm failure refuses with its reason", async () => {
        const gate = opts({
            readFarmFailure: (analysisId) => {
                expect(analysisId).toBe("a1");
                return { analysisId, reason: "the catalog farm is absent" };
            },
        });
        expect(await sandboxRefusal("a1", gate)).toContain("could not be composed: the catalog farm is absent");
    });

    test("the gate takes the record when it reads the machine, also when an image refusal comes first", async () => {
        const taken: string[] = [];
        const gate = opts({
            readiness: () => Promise.resolve(machine({ image: { state: "absent", image: "ghcr.io/inflexa-ai/sandbox-base:latest" } })),
            readFarmFailure: (analysisId) => {
                taken.push(analysisId);
                return null;
            },
        });
        expect(await sandboxRefusal("a1", gate)).toContain("`inflexa sandbox pull`");
        expect(taken).toEqual(["a1"]);
    });

    test("a refusal for a catalog transfer that unpacks does not take the record", async () => {
        const gate = opts({ transfers: () => [report("catalog", "running", true, null, "unpacking")], readFarmFailure: unexpected("readFarmFailure") });
        expect(await sandboxRefusal("a1", gate)).toContain("`inflexa sandbox status`");
    });
});

describe("transfersHoldingSandbox", () => {
    /** Readiness reads that a test sets, and that record each read. */
    function reads(image: "present" | "absent", store: "installed" | "incomplete", seen: string[] = []): SandboxReadinessOpts {
        return {
            imageReadiness: (name) => {
                seen.push("image");
                return Promise.resolve({ state: image, image: name });
            },
            inspectStoreContent: () => {
                seen.push("store");
                return Promise.resolve(store);
            },
        };
    }

    test("gives the same transfers that the gate refuses for", async () => {
        const unpacking = report("catalog", "running", true, null, "unpacking");
        const downloading = report("catalog", "running", true, null, "download");
        const pulling = report("runtime_image", "running", true);

        expect(await transfersHoldingSandbox([unpacking], reads("present", "installed"))).toEqual(["catalog"]);
        expect(await transfersHoldingSandbox([downloading, pulling], reads("present", "installed"))).toEqual([]);
        expect(await transfersHoldingSandbox([downloading], reads("present", "incomplete"))).toEqual(["catalog"]);
        expect(await transfersHoldingSandbox([pulling], reads("absent", "installed"))).toEqual(["runtime_image"]);
        expect(await transfersHoldingSandbox([report("provisioner_image", "running", true)], reads("absent", "incomplete"))).toEqual([]);
    });

    test("reads the machine only for a live transfer", async () => {
        const seen: string[] = [];

        expect(await transfersHoldingSandbox([report("catalog", "installed", false)], reads("absent", "incomplete", seen))).toEqual([]);
        expect(seen).toEqual([]);
    });
});

describe("a readiness read leaves the farm failure for the gate", () => {
    test("two reads report the failure, the gate names it, and the next read reports none", async () => {
        const storeRoot = mkdtempSync(join(tmpdir(), "inflexa-gate-"));
        try {
            const analysisId = randomUUIDv7();
            // No catalog farm in an empty store, thus the composition fails and records the reason.
            expect((await composeFullFarm({ storeRoot, analysisId })).isErr()).toBe(true);
            const readOpts: SandboxReadinessOpts = {
                imageReadiness: (image) => Promise.resolve({ state: "present", image }),
                inspectStoreContent: () => Promise.resolve("installed"),
            };
            const read = () => readSandboxReadiness(analysisId, readOpts);

            const first = (await read()).farm.failure;
            expect(first).toContain("the catalog farm is absent");
            expect((await read()).farm.failure).toBe(first);

            const gate = opts({ readiness: read, readFarmFailure: takeFarmCompositionFailure });
            expect(await sandboxRefusal(analysisId, gate)).toContain(`could not be composed: ${present(first, "the farm failure")}`);
            expect((await read()).farm.failure).toBeNull();
        } finally {
            rmSync(storeRoot, { recursive: true, force: true });
        }
    });
});

describe("downloadSizes", () => {
    /** Readers whose reads wait for the test, and that count each read. */
    function readers(): {
        readers: DownloadSizeReaders;
        answer: (image: number | null, store: number | null) => void;
        reads: () => number;
        tick: (ms: number) => void;
    } {
        let now = 0;
        let pending: ((answer: { image: number | null; store: number | null }) => void)[] = [];
        let reads = 0;
        const wait = (): Promise<{ image: number | null; store: number | null }> => {
            reads += 1;
            const { promise, resolve } = Promise.withResolvers<{ image: number | null; store: number | null }>();
            pending.push(resolve);
            return promise;
        };
        return {
            readers: {
                image: () => wait().then((answer) => answer.image),
                store: () => wait().then((answer) => answer.store),
                now: () => now,
            },
            answer: (image, store) => {
                const resolving = pending;
                pending = [];
                for (const resolve of resolving) resolve({ image, store });
            },
            reads: () => reads,
            tick: (ms) => {
                now += ms;
            },
        };
    }

    /** The readiness of an image that the engine does not hold. */
    const absent = (image: string): SandboxImageReadiness => ({ state: "absent", image });

    test("scenario: the sizes before a download — the first read gives null with no wait, and a later read gives the sizes", async () => {
        const r = readers();
        const sizes = downloadSizes(r.readers);

        expect(sizes(absent("sandbox:1"), "missing")).toEqual({ image: null, store: null });
        expect(sizes(absent("sandbox:1"), "missing")).toEqual({ image: null, store: null });
        expect(r.reads()).toBe(2);
        r.answer(488_000_000, 5_600_000_000);
        await Promise.sleep(0);

        expect(sizes(absent("sandbox:1"), "incomplete")).toEqual({ image: 488_000_000, store: 5_600_000_000 });
        r.tick(10 * 60_000);
        expect(sizes(absent("sandbox:1"), "incomplete")).toEqual({ image: 488_000_000, store: 5_600_000_000 });
        expect(r.reads()).toBe(2);
    });

    test("a size that the registry did not give is read again only after one minute, and a different image is its own size", async () => {
        const r = readers();
        const sizes = downloadSizes(r.readers);

        sizes(absent("sandbox:1"), "missing");
        r.answer(null, null);
        await Promise.sleep(0);
        expect(sizes(absent("sandbox:1"), "missing")).toEqual({ image: null, store: null });
        expect(r.reads()).toBe(2);

        r.tick(60_000);
        sizes(absent("sandbox:1"), "missing");
        expect(r.reads()).toBe(4);
        sizes(absent("sandbox:2"), "missing");
        expect(r.reads()).toBe(5);
    });

    test("a read that rejects gives null, and it is read again after one minute", async () => {
        let now = 0;
        let reads = 0;
        const sizes = downloadSizes({
            image: () => {
                reads += 1;
                return Promise.reject(new Error("the engine went away"));
            },
            store: () => Promise.resolve(5_600_000_000),
            now: () => now,
        });

        expect(sizes(absent("sandbox:1"), "missing")).toEqual({ image: null, store: null });
        await Promise.sleep(0);
        expect(sizes(absent("sandbox:1"), "missing")).toEqual({ image: null, store: 5_600_000_000 });
        expect(reads).toBe(1);

        now += 60_000;
        sizes(absent("sandbox:1"), "missing");
        expect(reads).toBe(2);
    });

    test.each<[string, SandboxImageReadiness, StoreContentState]>([
        ["a present image and an installed store", { state: "present", image: "sandbox:1" }, "installed"],
        ["a custom image and a local store", { state: "custom", image: "lab/sandbox:dev" }, "local"],
        ["an engine that fails and an installed store", { state: "engine_error", image: "sandbox:1", message: "down" }, "installed"],
    ])("%s read no size and give null", (_, image, store) => {
        const r = readers();
        expect(downloadSizes(r.readers)(image, store)).toEqual({ image: null, store: null });
        expect(r.reads()).toBe(0);
    });
});

describe("readMachineSandboxReadiness", () => {
    let asked: [SandboxImageReadiness, StoreContentState][] = [];
    beforeEach(() => {
        asked = [];
    });
    const readOpts: MachineSandboxReadinessOpts = {
        imageReadiness: (image) => Promise.resolve({ state: "absent", image }),
        inspectStoreContent: () => Promise.resolve("incomplete"),
        downloadBytes: (image, store) => {
            asked.push([image, store]);
            return { image: 488_000_000, store: 5_600_000_000 };
        },
    };

    test("gives the image, the store, the catalog farm, and the download sizes of the parts that it read", async () => {
        const machineRead: unknown = await readMachineSandboxReadiness(readOpts);
        expect(machineRead).toEqual({
            image: { state: "absent", image: anyOf(String) },
            store: "incomplete",
            catalogFarmPresent: false,
            downloadBytes: { image: 488_000_000, store: 5_600_000_000 },
        });
        const seen: unknown = asked;
        expect(seen).toEqual([[{ state: "absent", image: anyOf(String) }, "incomplete"]]);
    });

    test("reports a catalog farm that holds its lock file", async () => {
        assertTestSandbox(env.packageStoreDir);
        const farm = catalogFarmPath(env.packageStoreDir);
        mkdirSync(farm, { recursive: true });
        writeFileSync(join(farm, FARM_LOCK_FILE), "{}");
        try {
            expect((await readMachineSandboxReadiness(readOpts)).catalogFarmPresent).toBe(true);
        } finally {
            rmSync(farm, { recursive: true, force: true });
        }
    });

    test("leaves a recorded farm failure for readSandboxReadiness", async () => {
        const storeRoot = mkdtempSync(join(tmpdir(), "inflexa-gate-"));
        try {
            const analysisId = randomUUIDv7();
            expect((await composeFullFarm({ storeRoot, analysisId })).isErr()).toBe(true);
            await readMachineSandboxReadiness(readOpts);
            expect((await readSandboxReadiness(analysisId, readOpts)).farm.failure).toContain("the catalog farm is absent");
        } finally {
            rmSync(storeRoot, { recursive: true, force: true });
        }
    });
});

describe("the gate of the re-profile after an input change", () => {
    test("names a recorded farm failure, and leaves it for the next drive that a person starts", async () => {
        const storeRoot = mkdtempSync(join(tmpdir(), "inflexa-gate-"));
        const analysisId = randomUUIDv7();
        try {
            // No catalog farm in an empty store, thus the composition fails and records the reason.
            expect((await composeFullFarm({ storeRoot, analysisId })).isErr()).toBe(true);
            const gate: SandboxGateOpts = {
                ...INPUT_DRIFT_SANDBOX_GATE_OPTS,
                inputCount: () => ok(1),
                transfers: () => [],
                readiness: () => Promise.resolve(machine()),
            };

            expect(await sandboxRefusal(analysisId, gate)).toContain("the catalog farm is absent");
            expect(await sandboxRefusal(analysisId, gate)).toContain("the catalog farm is absent");
            expect(await sandboxRefusal(analysisId, opts({ readFarmFailure: takeFarmCompositionFailure }))).toContain("the catalog farm is absent");
        } finally {
            takeFarmCompositionFailure(analysisId);
            rmSync(storeRoot, { recursive: true, force: true });
        }
    });
});
