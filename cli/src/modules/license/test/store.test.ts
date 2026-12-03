import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { z } from "zod";

import { env } from "../../../lib/env.ts";
import { removeLicenseFiles } from "../../../test_support/license.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { deleteLicenseKey, installId, readLicenseKey, readLicenseRecord, saveLicenseKey, writeLicenseRecord } from "../store.ts";

afterEach(removeLicenseFiles);

/** The temporary files of an atomic write of `path` that stay in its folder: `<name>.<id>.tmp`. */
function tempFilesBeside(path: string): string[] {
    const name = basename(path);
    return readdirSync(dirname(path)).filter((entry) => entry.startsWith(`${name}.`) && entry.endsWith(".tmp"));
}

function writeRaw(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
}

describe("the license key file", () => {
    test("the key file mode: the key is written with mode 0600 through a temporary file", async () => {
        await awaitOk(saveLicenseKey("lk_live_abc123"));
        expect(readFileSync(env.licenseKeyPath, "utf8")).toBe("lk_live_abc123\n");
        expect(statSync(env.licenseKeyPath).mode & 0o777).toBe(0o600);
        expect(tempFilesBeside(env.licenseKeyPath)).toEqual([]);
        expect(await awaitOk(readLicenseKey())).toBe("lk_live_abc123");
    });

    test("a second key replaces the first, and the two writes leave no temporary file beside the key", async () => {
        await awaitOk(saveLicenseKey("first"));
        await awaitOk(saveLicenseKey("second"));
        expect(await awaitOk(readLicenseKey())).toBe("second");
        expect(tempFilesBeside(env.licenseKeyPath)).toEqual([]);
    });

    test("a rename that fails removes the temporary file, and the error is the error of the rename", async () => {
        // A folder at the key path makes the rename of the temporary file fail.
        mkdirSync(join(env.licenseKeyPath, "occupied"), { recursive: true });
        try {
            const error = (await saveLicenseKey("lk_live"))._unsafeUnwrapErr();
            expect(error).toMatchObject({ type: "io_failed", op: "write the license key", cause: { syscall: "rename" } });
            expect(tempFilesBeside(env.licenseKeyPath)).toEqual([]);
        } finally {
            rmSync(env.licenseKeyPath, { recursive: true, force: true });
        }
    });

    test("a key file that holds no valid key reads as no key: a CR or LF in the middle, a space, a control character, or too long", async () => {
        for (const text of ["lk\r\nlive", "lk\nlive", "lk live", "lk\u0007x", "k".repeat(257)]) {
            writeRaw(env.licenseKeyPath, `${text}\n`);
            expect({ text, key: await awaitOk(readLicenseKey()) }).toEqual({ text, key: null });
        }
    });

    test("a key of 256 characters with white space around it reads as the key", async () => {
        writeRaw(env.licenseKeyPath, ` ${"k".repeat(256)}\r\n`);
        expect(await awaitOk(readLicenseKey())).toBe("k".repeat(256));
    });

    test("no file and a file of white space both read as no key", async () => {
        expect(await awaitOk(readLicenseKey())).toBeNull();
        writeRaw(env.licenseKeyPath, "  \n");
        expect(await awaitOk(readLicenseKey())).toBeNull();
    });

    test("the delete does not read the key: a key file with no read permission is deleted", async () => {
        await awaitOk(saveLicenseKey("lk_secret"));
        chmodSync(env.licenseKeyPath, 0o000);
        expect(await awaitOk(deleteLicenseKey())).toBe(true);
        expect(existsSync(env.licenseKeyPath)).toBe(false);
    });

    test("a key that cannot be deleted is an error, and the key stays", async () => {
        await awaitOk(saveLicenseKey("lk_secret"));
        const folder = dirname(env.licenseKeyPath);
        chmodSync(folder, 0o555);
        try {
            expect((await deleteLicenseKey())._unsafeUnwrapErr()).toMatchObject({ type: "io_failed", op: "delete the license key" });
        } finally {
            chmodSync(folder, 0o755);
        }
        expect(existsSync(env.licenseKeyPath)).toBe(true);
    });

    test("the delete says if a key file was there, and a second delete is not an error", async () => {
        await awaitOk(saveLicenseKey("lk"));
        expect(await awaitOk(deleteLicenseKey())).toBe(true);
        expect(existsSync(env.licenseKeyPath)).toBe(false);
        expect(await awaitOk(deleteLicenseKey())).toBe(false);
    });
});

describe("the install ID", () => {
    test("the first call makes a UUID and keeps it, and the next call gives the same UUID", async () => {
        const first = await awaitOk(installId());
        expect(z.uuid().safeParse(first).success).toBe(true);
        expect(readFileSync(env.installIdPath, "utf8").trim()).toBe(first);
        expect(await awaitOk(installId())).toBe(first);
    });

    test("the made ID is a random version-4 UUID, with no time in it, and a new data folder gets a different one", async () => {
        const first = await awaitOk(installId());
        expect(z.uuidv4().safeParse(first).success).toBe(true);
        // The version nibble is 4, and the variant is the one of RFC 4122.
        expect(first[14]).toBe("4");
        expect("89ab").toContain(first[19] ?? "");
        rmSync(env.installIdPath);
        const second = await awaitOk(installId());
        expect(z.uuidv4().safeParse(second).success).toBe(true);
        expect(second).not.toBe(first);
    });

    test("a file that holds no UUID gets a new UUID", async () => {
        writeRaw(env.installIdPath, "my-laptop.local\n");
        const made = await awaitOk(installId());
        expect(z.uuid().safeParse(made).success).toBe(true);
        expect(readFileSync(env.installIdPath, "utf8").trim()).toBe(made);
    });

    test("a stored UUID with white space around it is kept", async () => {
        const stored = "0190f5a2-7b3c-7d4e-8f00-112233445566";
        writeRaw(env.installIdPath, `  ${stored}\n\n`);
        expect(await awaitOk(installId())).toBe(stored);
    });
});

describe("the license record", () => {
    const EMPTY = { confirmedAt: null, bundle: null };

    test("no file reads as the empty record", async () => {
        expect(await awaitOk(readLicenseRecord())).toEqual(EMPTY);
    });

    test("a malformed license.json reads as the empty record", async () => {
        for (const text of ["{not json", "[]", '{"confirmedAt": 5, "bundle": null}', '{"confirmedAt": null, "bundle": {"version": "v1.0.0"}}']) {
            writeRaw(env.licenseRecordPath, text);
            expect(await awaitOk(readLicenseRecord())).toEqual(EMPTY);
        }
    });

    test("a written record reads back the same", async () => {
        const record = { confirmedAt: "2026-12-01T10:00:00.000Z", bundle: { version: "v1.2.3", cliVersion: "1.4.0" } };
        await awaitOk(writeLicenseRecord(record));
        expect(await awaitOk(readLicenseRecord())).toEqual(record);
        expect(tempFilesBeside(env.licenseRecordPath)).toEqual([]);
    });
});
