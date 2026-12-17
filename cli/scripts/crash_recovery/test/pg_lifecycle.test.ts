import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { z } from "zod";

import {
    buildTrialDbName,
    createCleanupRegistry,
    isSuiteManagedDbName,
    parsePgUrl,
    queryBounded,
    runDockerSync,
    startChildWatchdog,
    TRIAL_DB_PREFIX,
    type BoundedPoolClient,
} from "../pg_lifecycle.ts";

describe("parsePgUrl (rule R13)", () => {
    test("parses standard postgres URLs with percent-decoded user, password, database, IPv6 brackets stripped, and sslmode=disable", () => {
        const parsed = parsePgUrl("postgresql://alice%201:secret%21@127.0.0.1:5433/my%20db?sslmode=disable&ssl=false")._unsafeUnwrap();
        expect(parsed).toEqual({
            host: "127.0.0.1",
            port: 5433,
            database: "my db",
            user: "alice 1",
            password: "secret!",
            sslMode: "disable",
        });

        const ipv6 = parsePgUrl("postgres://[::1]:5432/postgres")._unsafeUnwrap();
        expect(ipv6.host).toBe("::1");
        expect(ipv6.port).toBe(5432);
        expect(ipv6.sslMode).toBe("disable");

        const defaults = parsePgUrl("postgres://localhost")._unsafeUnwrap();
        expect(defaults.port).toBe(5432);
        expect(defaults.database).toBe("postgres");
        expect(defaults.sslMode).toBe("disable");
    });

    test("rejects non-postgres URLs, invalid ports, malformed percent-escapes, duplicate sslmode, and TLS query params", () => {
        expect(parsePgUrl("http://127.0.0.1:5432/db")._unsafeUnwrapErr().type).toBe("invalid_pg_url");
        expect(parsePgUrl("not a url")._unsafeUnwrapErr().type).toBe("invalid_pg_url");
        expect(parsePgUrl("postgres://127.0.0.1:0/db")._unsafeUnwrapErr().type).toBe("invalid_pg_url");
        expect(parsePgUrl("postgres://127.0.0.1:65536/db")._unsafeUnwrapErr().type).toBe("invalid_pg_url");
        expect(parsePgUrl("postgres://127.0.0.1:abc/db")._unsafeUnwrapErr().type).toBe("invalid_pg_url");
        expect(parsePgUrl("postgres://a%ZZ@127.0.0.1:5432/db")._unsafeUnwrapErr().type).toBe("invalid_pg_url");
        expect(parsePgUrl("postgres://127.0.0.1:5432/bad%ZZ")._unsafeUnwrapErr().type).toBe("invalid_pg_url");

        const requireErr = parsePgUrl("postgres://127.0.0.1:5432/db?sslmode=require")._unsafeUnwrapErr();
        expect(requireErr.type).toBe("invalid_pg_url");
        expect(requireErr.message).toContain("sslmode=disable");

        const dupSslMode = parsePgUrl("postgres://127.0.0.1:5432/db?sslmode=disable&sslmode=require")._unsafeUnwrapErr();
        expect(dupSslMode.type).toBe("invalid_pg_url");
        expect(dupSslMode.message).toContain("require");

        const sslTrue = parsePgUrl("postgres://127.0.0.1:5432/db?ssl=true")._unsafeUnwrapErr();
        expect(sslTrue.type).toBe("invalid_pg_url");
        expect(sslTrue.message).toContain("ssl parameter");

        const sslCert = parsePgUrl("postgres://127.0.0.1:5432/db?sslrootcert=/tmp/ca.pem")._unsafeUnwrapErr();
        expect(sslCert.type).toBe("invalid_pg_url");
        expect(sslCert.message).toContain("sslrootcert");
    });
});

describe("trial database naming and drop guard (rules R2, R3)", () => {
    test("mints sanitized, unique, <= 63 char database names preserving seq even for long trial ids", () => {
        const longTrial = "step_with_an_extremely_long_boundary_name_over_twenty_eight_chars";
        const db1 = buildTrialDbName(longTrial, 12345, "abc123", 1);
        const db2 = buildTrialDbName(longTrial, 12345, "abc123", 2);
        expect(db1.startsWith(TRIAL_DB_PREFIX)).toBe(true);
        expect(db1.length).toBeLessThanOrEqual(63);
        expect(db2.length).toBeLessThanOrEqual(63);
        expect(db1).not.toBe(db2);
        expect(isSuiteManagedDbName(db1)).toBe(true);
        expect(isSuiteManagedDbName(db2)).toBe(true);
    });

    test("enforces prefix, character set, and 63-char maximum on suite-managed database names", () => {
        expect(isSuiteManagedDbName("postgres")).toBe(false);
        expect(isSuiteManagedDbName("cortex")).toBe(false);
        expect(isSuiteManagedDbName(TRIAL_DB_PREFIX)).toBe(false);
        expect(isSuiteManagedDbName(`${TRIAL_DB_PREFIX}bad"name`)).toBe(false);
        expect(isSuiteManagedDbName(`${TRIAL_DB_PREFIX}bad-dash`)).toBe(false);
        expect(isSuiteManagedDbName(`${TRIAL_DB_PREFIX}${"a".repeat(63 - TRIAL_DB_PREFIX.length)}`)).toBe(true);
        expect(isSuiteManagedDbName(`${TRIAL_DB_PREFIX}${"a".repeat(64 - TRIAL_DB_PREFIX.length)}`)).toBe(false);
    });
});

describe("queryBounded and runDockerSync (rule R3)", () => {
    test("applies SET statement_timeout once per distinct physical client including reconnects", async () => {
        const executedByClient: string[][] = [[], []];
        const makeClient = (idx: number): BoundedPoolClient => ({
            query(sql: string): Promise<{ rows: unknown[] }> {
                executedByClient[idx]?.push(sql);
                return Promise.resolve({ rows: [] });
            },
            release() {
                // no-op fake release
            },
        });
        const clientA = makeClient(0);
        const clientB = makeClient(1);
        const sequence = [clientA, clientA, clientB];
        let callIdx = 0;
        const fakePool = {
            connect(): Promise<BoundedPoolClient> {
                const next = sequence[callIdx] ?? clientB;
                callIdx += 1;
                return Promise.resolve(next);
            },
        };

        const rowSchema = z.object({ n: z.number() });
        await queryBounded(fakePool, "SELECT 1", rowSchema, undefined, 5000);
        await queryBounded(fakePool, "SELECT 2", rowSchema, undefined, 5000);
        await queryBounded(fakePool, "SELECT 3", rowSchema, undefined, 5000);

        expect(executedByClient[0]).toEqual(["SET statement_timeout = 5000", "SELECT 1", "SELECT 2"]);
        expect(executedByClient[1]).toEqual(["SET statement_timeout = 5000", "SELECT 3"]);
    });

    test("runDockerSync returns Err rather than throwing ENOENT when executable is missing", () => {
        const missing = runDockerSync(["version"], 1000, "nonexistent-docker-binary-inflexa-test");
        expect(missing.isErr()).toBe(true);
        expect(missing._unsafeUnwrapErr().length).toBeGreaterThan(0);
    });
});

describe("CleanupRegistry and spawn-time child watchdog (rule R3)", () => {
    test("kills a hanging child with SIGKILL, memoizes concurrent teardown, refuses post-teardown homes, and kills late children", async () => {
        const registry = createCleanupRegistry();
        const dir = registry.createTempHome("watchdog");
        expect(existsSync(dir)).toBe(true);

        const dropped: string[] = [];
        registry.trackDatabase(`${TRIAL_DB_PREFIX}trial_1`);
        registry.trackDatabase(`${TRIAL_DB_PREFIX}trial_2`);
        registry.untrackDatabase(`${TRIAL_DB_PREFIX}trial_2`);
        // An unmanaged database name must be ignored by trackDatabase and never dropped.
        registry.trackDatabase("postgres");

        const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(30_000);"], {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
        });
        registry.trackChild(child);
        const watchdog = startChildWatchdog(child, 150, registry);

        const waited = await watchdog.awaitExit();
        expect(waited.timedOut).toBe(true);
        expect(waited.signalCode).toBe("SIGKILL");

        let dropFinished = false;
        const slowDrop = async (dbName: string): Promise<void> => {
            await Bun.sleep(40);
            dropped.push(dbName);
            dropFinished = true;
        };

        // Concurrent second teardown call must await the active teardown instead of returning early.
        const first = registry.teardown(slowDrop);
        const second = registry.teardown(slowDrop);
        await second;
        expect(dropFinished).toBe(true);
        await first;

        expect(registry.isTornDown()).toBe(true);
        expect(existsSync(dir)).toBe(false);
        expect(dropped).toEqual([`${TRIAL_DB_PREFIX}trial_1`]);
        expect(registry.getCleanupFailures()).toEqual([]);
        expect(() => registry.createTempHome("late")).toThrow("suite teardown in progress");

        // A child tracked after teardown must be SIGKILLed immediately so signal races cannot orphan workers.
        const lateChild = Bun.spawn([process.execPath, "-e", "await Bun.sleep(30_000);"], {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
        });
        registry.trackChild(lateChild);
        await lateChild.exited;
        expect(lateChild.signalCode).toBe("SIGKILL");
    });

    test("records cleanup failures when dropping a tracked database throws", async () => {
        const registry = createCleanupRegistry();
        registry.trackDatabase(`${TRIAL_DB_PREFIX}stuck_db`);
        await registry.teardown(() => Promise.reject(new Error("object_in_use")));
        expect(registry.getCleanupFailures()).toEqual([`drop database ${TRIAL_DB_PREFIX}stuck_db: Error: object_in_use`]);
    });
});
