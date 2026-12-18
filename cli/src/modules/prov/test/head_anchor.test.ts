import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { randomUUIDv7 } from "bun";
import { ok } from "neverthrow";

import { pruneChainHeadAnchor, pruneChainHeadAnchors, readChainHeadAnchor, recordChainHeadAnchor, resetChainHeadsForTests } from "../head_anchor.ts";

let tempDir: string | null = null;

function useTempAnchor(): string {
    const dir = join(tmpdir(), `prov-head-anchor-test-${randomUUIDv7()}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "prov_chain_heads.json");
    resetChainHeadsForTests(path);
    tempDir = dir;
    return path;
}

afterEach(() => {
    resetChainHeadsForTests(null);
    if (tempDir !== null) {
        rmSync(tempDir, { recursive: true, force: true });
        tempDir = null;
    }
});

describe("external monotonic chain-head anchor (prov_chain_heads.json)", () => {
    const H1 = "11".repeat(32);
    const H2 = "22".repeat(32);
    const H3 = "33".repeat(32);
    const FORK = "ff".repeat(32);

    test("advances monotonically with mode 0600 and rejects rollback or fork (R3)", async () => {
        const path = useTempAnchor();
        const stored = new Map<number, string>([
            [1, H1],
            [2, H2],
            [3, H3],
        ]);
        const lookup = (seq: number) => ok(stored.get(seq) ?? null);

        expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toBeNull();
        (await recordChainHeadAnchor("a1", { seq: 1, chainHash: H1 }, lookup))._unsafeUnwrap();
        expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toEqual({ seq: 1, chainHash: H1 });
        expect(statSync(path).mode & 0o777).toBe(0o600);

        // Monotonic advance when DB still holds H1 at seq 1 succeeds.
        (await recordChainHeadAnchor("a1", { seq: 2, chainHash: H2 }, lookup))._unsafeUnwrap();
        expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toEqual({ seq: 2, chainHash: H2 });

        // Same (seq, chainHash) is an idempotent no-op.
        (await recordChainHeadAnchor("a1", { seq: 2, chainHash: H2 }, lookup))._unsafeUnwrap();

        // Benign cross-process race: DB still holds H2 at seq 2 and H1 at seq 1, so a late
        // notification for (1, H1) is a safe no-op that preserves the higher anchor at seq 2.
        (await recordChainHeadAnchor("a1", { seq: 1, chainHash: H1 }, lookup))._unsafeUnwrap();
        expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toEqual({ seq: 2, chainHash: H2 });

        // Genuine rollback: DB was restored to seq 1 (seq 2 is gone) -> rejected as anchor_rollback.
        const rolledBackLookup = (seq: number) => ok(seq === 1 ? H1 : null);
        const rollback = await recordChainHeadAnchor("a1", { seq: 1, chainHash: H1 }, rolledBackLookup);
        expect(rollback._unsafeUnwrapErr().type).toBe("anchor_rollback");
        expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toEqual({ seq: 2, chainHash: H2 });

        // Fork at same seq is rejected.
        const sameSeqFork = await recordChainHeadAnchor("a1", { seq: 2, chainHash: FORK }, lookup);
        expect(sameSeqFork._unsafeUnwrapErr().type).toBe("anchor_fork");

        // A rolled-back DB advancing to seq 3 with a forked history at seq 2 must not overwrite the anchor.
        const forkedLookup = (seq: number) => ok(seq === 2 ? FORK : H3);
        const overtakeFork = await recordChainHeadAnchor("a1", { seq: 3, chainHash: H3 }, forkedLookup);
        expect(overtakeFork._unsafeUnwrapErr().type).toBe("anchor_fork");
        expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toEqual({ seq: 2, chainHash: H2 });
    });

    test("concurrent updates for distinct analyses serialize cleanly under the advisory lock", async () => {
        useTempAnchor();

        await Promise.all(
            Array.from({ length: 8 }, (_, i) => {
                const chainHash = String(i).padStart(2, "0").repeat(32);
                return recordChainHeadAnchor(`ana-${i}`, { seq: 1, chainHash }, (seq) => ok(seq === 1 ? chainHash : null));
            }),
        );

        for (let i = 0; i < 8; i++) {
            expect(readChainHeadAnchor(`ana-${i}`)._unsafeUnwrap()).toEqual({
                seq: 1,
                chainHash: String(i).padStart(2, "0").repeat(32),
            });
        }
    });

    test("never resurrects an orphaned anchor when the analysis row was deleted before lock acquisition (DB-07)", async () => {
        useTempAnchor();
        (await recordChainHeadAnchor("a1", { seq: 1, chainHash: H1 }, (seq) => ok(seq === 1 ? H1 : null)))._unsafeUnwrap();
        (await pruneChainHeadAnchor("a1"))._unsafeUnwrap();
        expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toBeNull();

        // Late in-flight flush enters recordChainHeadAnchor after delete + prune: SQLite now returns null.
        (await recordChainHeadAnchor("a1", { seq: 2, chainHash: H2 }, () => ok(null)))._unsafeUnwrap();
        expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toBeNull();
    });

    test("corrupt prov_chain_heads.json and uppercase chainHash fail closed; prototype keys are ignored (T5)", () => {
        const path = useTempAnchor();
        writeFileSync(path, "{not valid json", { mode: 0o600 });
        expect(readChainHeadAnchor("a1")._unsafeUnwrapErr().type).toBe("anchor_corrupt");

        writeFileSync(path, JSON.stringify({ version: 1, heads: { a1: { seq: 1, chainHash: "AB".repeat(32) } } }), { mode: 0o600 });
        expect(readChainHeadAnchor("a1")._unsafeUnwrapErr().type).toBe("anchor_corrupt");

        writeFileSync(path, JSON.stringify({ version: 1, heads: { a1: { seq: 1, chainHash: H1 } } }), { mode: 0o600 });
        expect(readChainHeadAnchor("constructor")._unsafeUnwrap()).toBeNull();
        expect(readChainHeadAnchor("toString")._unsafeUnwrap()).toBeNull();
        expect(readChainHeadAnchor("__proto__")._unsafeUnwrap()).toBeNull();
    });

    test("pruneChainHeadAnchor and batched pruneChainHeadAnchors remove only deleted analyses", async () => {
        useTempAnchor();
        // No-op when file does not exist yet
        (await pruneChainHeadAnchor("missing"))._unsafeUnwrap();
        (await pruneChainHeadAnchors([]))._unsafeUnwrap();

        (await recordChainHeadAnchor("a1", { seq: 1, chainHash: H1 }, (seq) => ok(seq === 1 ? H1 : null)))._unsafeUnwrap();
        (await recordChainHeadAnchor("a2", { seq: 1, chainHash: H2 }, (seq) => ok(seq === 1 ? H2 : null)))._unsafeUnwrap();
        (await recordChainHeadAnchor("a3", { seq: 1, chainHash: H3 }, (seq) => ok(seq === 1 ? H3 : null)))._unsafeUnwrap();

        (await pruneChainHeadAnchors(["a1", "a3"]))._unsafeUnwrap();
        expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toBeNull();
        expect(readChainHeadAnchor("a3")._unsafeUnwrap()).toBeNull();
        expect(readChainHeadAnchor("a2")._unsafeUnwrap()).toEqual({ seq: 1, chainHash: H2 });
    });
});
