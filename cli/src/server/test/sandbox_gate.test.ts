import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { randomUUIDv7 } from "bun";
import { FARM_LOCK_FILE } from "@inflexa-ai/harness";

import type { SandboxImageReadiness, StoreContentState } from "../../api/runs.ts";
import { env } from "../../lib/env.ts";
import { catalogFarmPath, composeFullFarm } from "../../modules/libs/composition.ts";
import { assertTestSandbox } from "../../test_support/sandbox.ts";
import type { TransferReport } from "../../modules/libs/transfers.ts";
import type { TransferKind, TransferPhase, TransferStatus } from "../../types/store.ts";
import {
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

describe("sandboxRefusal of the profile of a source", () => {
    /** A machine with the image and the store, a farm of `farmId` with no failure, and no transfer, unless a test changes it. */
    function gate(over: Partial<SandboxGateOpts> = {}, seen: string[] = []): SandboxGateOpts {
        return {
            transfers: () => [],
            readiness: (farmId) => {
                seen.push(farmId);
                return Promise.resolve({
                    image: { state: "present", image: "sandbox-base" },
                    store: "installed",
                    farm: { present: false, catalogPresent: true, failure: null },
                });
            },
            readFarmFailure: () => null,
            ...over,
        };
    }

    test("passes with no farm yet, because the first profile makes the farm, and reads the farm of the source", async () => {
        const seen: string[] = [];

        expect(await sandboxRefusal("source-s1", gate({}, seen))).toBeNull();
        expect(seen).toEqual(["source-s1"]);
    });

    test("refuses with the recorded failure of the farm of the source", async () => {
        const refusal = await sandboxRefusal(
            "source-s1",
            gate({ readFarmFailure: (farmId) => (farmId === "source-s1" ? { analysisId: farmId, reason: "a package is absent" } : null) }),
        );

        expect(refusal).toBe(
            "The package farm of the profile could not be composed: a package is absent. Run `inflexa store ls` to see the store, then try again.",
        );
    });

    test("refuses while a catalog transfer merges into the store, before it reads the machine", async () => {
        const seen: string[] = [];

        const refusal = await sandboxRefusal("source-s1", gate({ transfers: () => [report("catalog", "running", true, null, "unpacking")] }, seen));

        expect(refusal).toBe("A sandbox download is in flight. Run `inflexa sandbox status` to watch it, then try again when it ends.");
        expect(seen).toEqual([]);
    });
});

describe("a readiness read leaves the farm failure", () => {
    test("two reads report the same failure", async () => {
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
