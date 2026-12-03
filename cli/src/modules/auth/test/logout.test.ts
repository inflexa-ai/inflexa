import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { env } from "../../../lib/env.ts";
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

    test("already logged out: no tokens and no key prints that no one is logged in, and exits zero", async () => {
        const out = await captureConsole(logout);
        expect(out.stdout).toBe("  No one is logged in.\n");
        expect(out.stderr).toBe("");
        expect(out.exitCode ?? 0).toBe(0);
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
