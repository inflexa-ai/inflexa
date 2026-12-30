import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { z } from "zod";

import { env } from "../../../lib/env.ts";
import { AUTH0_CHILD_TEST_TIMEOUT_MS, childAuthPath, runAuth0Child, writeAuthFile } from "../../../test_support/auth0_child.ts";
import { captureConsole } from "../../../test_support/console_capture.ts";
import { fakeFetch } from "../../../test_support/fake_fetch.ts";
import { removeLicenseFiles } from "../../../test_support/license.ts";
import { replaceProperty } from "../../../test_support/replace_property.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { saveLicenseKey } from "../../license/store.ts";
import { logout } from "../logout.ts";

beforeEach(() => {
    // The revocation reaches Auth0 only when the build has its values. Either way it must not reach the network.
    replaceProperty(
        globalThis,
        "fetch",
        fakeFetch(() => Promise.resolve(new Response(null, { status: 200 }))),
    );
    replaceProperty(console, "warn", () => undefined);
});

afterEach(() => {
    removeLicenseFiles();
    rmSync(env.authPath, { force: true });
});

function writeStoredSignIn(): void {
    mkdirSync(dirname(env.authPath), { recursive: true });
    writeFileSync(
        env.authPath,
        JSON.stringify({ accessToken: "at", refreshToken: "rt", idToken: "it", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
    );
}

describe("inflexa auth logout", () => {
    test("a license key and no sign-in: the key file goes, the CLI says so, and exits zero", async () => {
        await awaitOk(saveLicenseKey("lk_live"));
        const out = await captureConsole(logout);
        expect(existsSync(env.licenseKeyPath)).toBe(false);
        expect(out.stdout).toContain("Deleted the license key of Inflexa Pro.");
        expect(out.stdout).toContain("No one is logged in.");
        expect(out.exitCode ?? 0).toBe(0);
    });

    test("already logged out with no config folder: the logout makes no folder and no lock, and exits zero", async () => {
        const folder = dirname(env.authPath);
        rmSync(folder, { recursive: true, force: true });
        let out: Awaited<ReturnType<typeof captureConsole>>;
        let folderMade: boolean;
        try {
            out = await captureConsole(logout);
            folderMade = existsSync(folder);
        } finally {
            mkdirSync(folder, { recursive: true });
        }
        expect(out.stdout).toBe("  No one is logged in.\n");
        expect(out.exitCode ?? 0).toBe(0);
        expect(folderMade).toBe(false);
    });

    test("already logged out: no tokens and no key prints that no one is logged in, and exits zero", async () => {
        const out = await captureConsole(logout);
        expect(out.stdout).toBe("  No one is logged in.\n");
        expect(out.stderr).toBe("");
        expect(out.exitCode ?? 0).toBe(0);
    });

    test("an orphan temp file with no auth.json is swept by logout under the refresh lock", async () => {
        const refreshOrphan = `${env.authPath}.refresh.01900000-0000-7000-8000-000000000010.tmp`;
        const staleLoginOrphan = `${env.authPath}.login.01900000-0000-7000-8000-000000000011.tmp`;
        const oldTime = new Date(Date.now() - 60_000);
        mkdirSync(dirname(env.authPath), { recursive: true });
        writeFileSync(refreshOrphan, "orphan-refresh", { mode: 0o600 });
        writeFileSync(staleLoginOrphan, "orphan-login", { mode: 0o600 });
        utimesSync(staleLoginOrphan, oldTime, oldTime);
        try {
            const out = await captureConsole(logout);
            expect(out.exitCode ?? 0).toBe(0);
            expect(existsSync(refreshOrphan)).toBe(false);
            expect(existsSync(staleLoginOrphan)).toBe(false);
        } finally {
            rmSync(refreshOrphan, { force: true });
            rmSync(staleLoginOrphan, { force: true });
        }
    });

    test("a key and a sign-in: the key file and auth.json both go", async () => {
        await awaitOk(saveLicenseKey("lk_live"));
        writeStoredSignIn();
        const out = await captureConsole(logout);
        expect(existsSync(env.licenseKeyPath)).toBe(false);
        expect(existsSync(env.authPath)).toBe(false);
        expect(out.stdout).toContain("Deleted the license key of Inflexa Pro.");
        expect(out.stdout).toContain("Logged out.");
        expect(out.exitCode ?? 0).toBe(0);
    });

    test("a sign-in and no key: auth.json goes, and the CLI says nothing about a key", async () => {
        writeStoredSignIn();
        const out = await captureConsole(logout);
        expect(existsSync(env.authPath)).toBe(false);
        expect(out.stdout).not.toContain("license key");
    });
});

describe("inflexa auth logout with a key that does not delete", () => {
    test("a key that the CLI cannot delete sets the exit code 1, and the sign-out still runs", async () => {
        await awaitOk(saveLicenseKey("lk_live"));
        writeStoredSignIn();
        // A folder with no write permission refuses the delete of its entries: the key stays, and the logout reports it.
        const folder = dirname(env.licenseKeyPath);
        chmodSync(folder, 0o555);
        let out: Awaited<ReturnType<typeof captureConsole>>;
        try {
            out = await captureConsole(logout);
        } finally {
            chmodSync(folder, 0o755);
        }
        expect(out.stderr).toStartWith("  Could not delete the license key:");
        expect(out.exitCode).toBe(1);
        expect(existsSync(env.licenseKeyPath)).toBe(true);
        expect(existsSync(env.authPath)).toBe(false);
        expect(out.stdout).toContain("Logged out.");
    });
});

describe("inflexa auth logout with a lock that a crashed holder left", () => {
    test("a lock of a process that ended is reclaimed at once: the sign-out deletes auth.json, and no lock stays", async () => {
        writeStoredSignIn();
        const lock = env.authPath + ".lock";
        const dead = Bun.spawnSync(["true"]).pid;
        writeFileSync(lock, JSON.stringify({ pid: dead, machine: null, host: null, start: null, token: "crashed" }) + "\n");

        const out = await captureConsole(logout);

        expect(out.stdout).toContain("Logged out.");
        expect(out.exitCode ?? 0).toBe(0);
        expect(existsSync(env.authPath)).toBe(false);
        expect(existsSync(lock)).toBe(false);
    });

    test("a lock file that is not a lock record and is older than 30 s is reclaimed", async () => {
        writeStoredSignIn();
        const lock = env.authPath + ".lock";
        writeFileSync(lock, "4242 crashed\n");
        const past = new Date(Date.now() - 31_000);
        utimesSync(lock, past, past);

        const out = await captureConsole(logout);

        expect(out.stdout).toContain("Logged out.");
        expect(out.exitCode ?? 0).toBe(0);
        expect(existsSync(env.authPath)).toBe(false);
        expect(existsSync(lock)).toBe(false);
    });
});

describe("inflexa auth logout with a sign-in that does not go", () => {
    test("a live holder keeps the lock past the wait, also when the lock is old: the sign-in and the lock stay, and the CLI exits 1", async () => {
        writeStoredSignIn();
        const lock = env.authPath + ".lock";
        // A different acquisition of this live process, stamped long ago as after a sleep: age does not free a live holder.
        const held = JSON.stringify({ pid: process.pid, machine: null, host: null, start: null, token: "other" }) + "\n";
        writeFileSync(lock, held);
        const past = new Date(Date.now() - 3_600_000);
        utimesSync(lock, past, past);
        // The clock jumps 25 s at each read: the wait ends at its first check.
        const now = Date.now.bind(Date);
        let shift = 0;
        replaceProperty(Date, "now", () => now() + (shift += 25_000));
        let out: Awaited<ReturnType<typeof captureConsole>>;
        let lockText: string;
        try {
            out = await captureConsole(logout);
        } finally {
            lockText = readFileSync(lock, "utf8");
            rmSync(lock, { force: true });
        }
        expect(lockText).toBe(held);
        expect(out.stderr).toBe("  Could not sign out: a different inflexa process holds the lock of the sign-in. Try again.\n");
        expect(out.stdout).not.toContain("Logged out.");
        expect(out.exitCode).toBe(1);
        expect(existsSync(env.authPath)).toBe(true);
    });

    test("a folder at the lock path: the sign-out fails at once with the cause, and the sign-in stays", async () => {
        writeStoredSignIn();
        const lock = env.authPath + ".lock";
        mkdirSync(lock);
        let out: Awaited<ReturnType<typeof captureConsole>>;
        const started = performance.now();
        try {
            out = await captureConsole(logout);
        } finally {
            rmSync(lock, { recursive: true, force: true });
        }
        // The wait of 20 s is for a live holder; a lock that cannot be read ends the sign-out at once.
        expect(performance.now() - started).toBeLessThan(2_000);
        expect(out.stderr).toStartWith("  Could not sign out: could not make the lock of the sign-in:");
        expect(out.stderr).toContain("EISDIR");
        expect(out.exitCode).toBe(1);
        expect(existsSync(env.authPath)).toBe(true);
    });

    test("an auth.json that cannot be deleted: the CLI prints the failure and no success message, and exits 1", async () => {
        // A folder in the place of auth.json: the load cannot read it, the lock goes beside it, and the delete fails.
        mkdirSync(join(env.authPath, "entry"), { recursive: true });
        let out: Awaited<ReturnType<typeof captureConsole>>;
        try {
            out = await captureConsole(logout);
        } finally {
            rmSync(env.authPath, { recursive: true, force: true });
        }
        expect(out.stderr).toStartWith("  Could not write the auth token file:");
        expect(out.stdout).not.toContain("Logged out.");
        expect(out.exitCode).toBe(1);
        expect(existsSync(env.authPath + ".lock")).toBe(false);
    });

    test("a stale temp file that fails to sweep after auth.json is deleted still reports the sign-in deleted", async () => {
        const { spyOn } = await import("bun:test");
        const { err } = await import("neverthrow");
        const authMod = await import("../auth.ts");
        const { deleteStoredSignIn } = await import("../logout.ts");
        writeStoredSignIn();
        const spy = spyOn(authMod, "sweepAuthTempFiles").mockImplementationOnce(() => err({ type: "token_write_failed", cause: new Error("EACCES") }));
        try {
            const result = await deleteStoredSignIn();
            expect(existsSync(env.authPath)).toBe(false);
            const error = result._unsafeUnwrapErr();
            expect(error.outcome.signIn).toBe("deleted");
            expect(error.failures.length).toBeGreaterThan(0);
        } finally {
            spy.mockRestore();
        }
    });
});

describe("inflexa auth logout with a lock that cannot be made", () => {
    test("the sign-in stays, the CLI prints the failure and no success message, and exits 1", async () => {
        writeStoredSignIn();
        // A folder with no write permission refuses the lock file beside auth.json.
        const folder = dirname(env.authPath);
        chmodSync(folder, 0o555);
        let out: Awaited<ReturnType<typeof captureConsole>>;
        try {
            out = await captureConsole(logout);
        } finally {
            chmodSync(folder, 0o755);
        }
        expect(out.stderr).toStartWith("  Could not sign out: could not make the lock of the sign-in:");
        expect(out.stdout).not.toContain("Logged out.");
        expect(out.stdout).not.toContain("No one is logged in.");
        expect(out.exitCode).toBe(1);
        expect(existsSync(env.authPath)).toBe(true);
    });

    test("a file in the place of the config folder: the CLI prints the failure and no success message, and exits 1", async () => {
        const folder = dirname(env.authPath);
        rmSync(folder, { recursive: true, force: true });
        mkdirSync(dirname(folder), { recursive: true });
        writeFileSync(folder, "not a folder");
        let out: Awaited<ReturnType<typeof captureConsole>>;
        try {
            out = await captureConsole(logout);
        } finally {
            rmSync(folder, { force: true });
            mkdirSync(folder, { recursive: true });
        }
        expect(out.stderr).toStartWith("  Could not sign out: could not make the lock of the sign-in:");
        expect(out.stdout).not.toContain("Logged out.");
        expect(out.exitCode).toBe(1);
    });
});

const raceSchema = z.object({
    refresh: z.union([z.object({ token: z.string() }), z.object({ error: z.string() })]),
    signOut: z.object({ signIn: z.string().optional(), failures: z.array(z.string()).optional() }),
    refreshed: z.array(z.string().nullable()),
    revoked: z.array(z.string().nullable()),
    signInStored: z.boolean(),
    lockStored: z.boolean(),
    tmpStored: z.boolean(),
});

/** Run a refresh and a sign-out at the same time in a child process (signout_race_child.ts), on a sign-in that is near expiry. */
async function race(order: "refresh-first" | "sign-out-first" | "refresh-asleep" | "refresh-lock-lost"): Promise<z.infer<typeof raceSchema>> {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-signout-race-")));
    try {
        writeAuthFile(childAuthPath(home), { accessToken: "AT1", refreshToken: "RT1", idToken: "IT", expiresAt: new Date(Date.now() + 30_000).toISOString() });
        const stdout = await runAuth0Child(join(import.meta.dir, "signout_race_child.ts"), [order], home);
        return JSON.parseResult(stdout, raceSchema)._unsafeUnwrap();
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
}

describe("sign-out under the refresh lock", () => {
    test(
        "a refresh ends after a sign-out starts: the sign-out revokes the rotated token, and the sign-in stays deleted",
        async () => {
            expect(await race("refresh-first")).toEqual({
                refresh: { token: "AT-next" },
                signOut: { signIn: "deleted" },
                refreshed: ["RT1"],
                revoked: ["RT-next"],
                signInStored: false,
                lockStored: false,
                tmpStored: false,
            });
        },
        AUTH0_CHILD_TEST_TIMEOUT_MS,
    );

    test(
        "a refresh waits on a sign-out: it finds no sign-in and sends no refresh request",
        async () => {
            expect(await race("sign-out-first")).toEqual({
                refresh: { error: "not_authenticated" },
                signOut: { signIn: "deleted" },
                refreshed: [],
                revoked: ["RT1"],
                signInStored: false,
                lockStored: false,
                tmpStored: false,
            });
        },
        AUTH0_CHILD_TEST_TIMEOUT_MS,
    );
    test(
        "a refresh that sleeps past 30 s keeps its lock: the sign-out waits, then revokes the rotated token",
        async () => {
            expect(await race("refresh-asleep")).toEqual({
                refresh: { token: "AT-next" },
                signOut: { signIn: "deleted" },
                refreshed: ["RT1"],
                revoked: ["RT-next"],
                signInStored: false,
                lockStored: false,
                tmpStored: false,
            });
        },
        AUTH0_CHILD_TEST_TIMEOUT_MS,
    );

    test(
        "a refresh whose lock a reclaim took: its save is refused, the rotated token is revoked, and no token stays on disk",
        async () => {
            expect(await race("refresh-lock-lost")).toEqual({
                refresh: { error: "refresh_failed" },
                signOut: { signIn: "deleted" },
                refreshed: ["RT1"],
                revoked: ["RT1", "RT-next"],
                signInStored: false,
                lockStored: false,
                tmpStored: false,
            });
        },
        AUTH0_CHILD_TEST_TIMEOUT_MS,
    );
});
