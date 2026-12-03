import { dirname } from "node:path";

import { randomUUIDv7 } from "bun";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { env } from "../../lib/env.ts";
import { isPrintableAscii } from "../../lib/text.ts";
import { errnoCode, mkdirResult, readFileResult, renameResult, rmResult, statResult, writeFileResult, type FsError } from "../../lib/fs.ts";

/** The bundle that the server serves, and the CLI version that selected it. */
export type RecordedBundle = {
    /** The release tag of the bundle, for example `v1.2.3`: the name of its folder in `env.guiDir`. */
    readonly version: string;
    /** The CLI version that asked Nexus for this bundle. A different CLI version asks again. */
    readonly cliVersion: string;
};

/** The record of `license.json`. */
export type LicenseRecord = {
    /** The time of the last `licensed: true` of Nexus, as an ISO 8601 string, or `null` after a `licensed: false`. */
    readonly confirmedAt: string | null;
    readonly bundle: RecordedBundle | null;
};

const EMPTY_RECORD: LicenseRecord = { confirmedAt: null, bundle: null };

const recordSchema = z.object({
    confirmedAt: z.string().nullable(),
    bundle: z.object({ version: z.string(), cliVersion: z.string() }).nullable(),
});

/** Write `data` to `path` through a temporary file and a rename, thus a reader never sees a part of it. */
function writeAtomic(path: string, data: string, op: string, mode: number): Result<void, FsError> {
    // A name for each write: a dev server, a production server, and `inflexa auth logout` can write one file at the same time.
    const tmpPath = `${path}.${randomUUIDv7()}.tmp`;
    return mkdirResult(dirname(path), op).andThen(() =>
        writeFileResult(tmpPath, data, op, { mode })
            .andThen(() => renameResult(tmpPath, path, op))
            // A failed write or rename must not leave a copy of the key behind under a name that no later write reuses.
            .orElse((e) => rmResult(tmpPath, op).andThen(() => err(e))),
    );
}

/** The file of `path`, or `null` when it does not exist. */
function readIfExists(path: string, op: string): Result<string | null, FsError> {
    return readFileResult(path, op).orElse((e) => (errnoCode(e.cause) === "ENOENT" ? ok(null) : err(e)));
}

/** The stored license key, or `null` when the person entered none. */
export function readLicenseKey(): Result<string | null, FsError> {
    return readIfExists(env.licenseKeyPath, "read the license key").map((text) => {
        const key = text?.trim() ?? "";
        // The file is a second entry of the key: a hand edit can put a control character in it, and the key goes into
        // an HTTP header. Such a file names no key, and the person enters the key again.
        return isLicenseKeyText(key) ? key : null;
    });
}

/** The longest license key that the CLI keeps. A key of Nexus is far shorter. */
export const MAX_LICENSE_KEY_LENGTH = 256;

/** True for text that can be a license key: 1 to 256 printable ASCII characters, with no space. */
export function isLicenseKeyText(key: string): boolean {
    return key.length > 0 && key.length <= MAX_LICENSE_KEY_LENGTH && Array.from(key).every((char) => char !== " " && isPrintableAscii(char));
}

/** Keep the license key with the mode of the auth file, `0600`: the key is a credential. */
export function saveLicenseKey(key: string): Result<void, FsError> {
    return writeAtomic(env.licenseKeyPath, `${key}\n`, "write the license key", 0o600);
}

/** Delete the license key. True when a key file was there. */
export function deleteLicenseKey(): Result<boolean, FsError> {
    return statResult(env.licenseKeyPath, "find the license key").match(
        () => rmResult(env.licenseKeyPath, "delete the license key").map(() => true),
        (e) => (errnoCode(e.cause) === "ENOENT" ? ok(false) : err(e)),
    );
}

/**
 * The install ID of this data folder. The first call makes a random UUID and keeps it. A file that holds no UUID gets
 * a new one: Nexus refuses a request whose install ID is not a UUID.
 */
export function installId(): Result<string, FsError> {
    return readIfExists(env.installIdPath, "read the install ID").andThen((text) => {
        const stored = text?.trim() ?? "";
        if (z.uuid().safeParse(stored).success) return ok(stored);
        // Version 4, not the v7 of the repository: the first 48 bits of a v7 are the time at which it was made, and the
        // install ID must hold no data, only random bits.
        const made = crypto.randomUUID();
        return writeAtomic(env.installIdPath, `${made}\n`, "write the install ID", 0o644).map(() => made);
    });
}

/** The record of `license.json`. A missing or malformed file is the empty record: the server then asks Nexus again. */
export function readLicenseRecord(): Result<LicenseRecord, FsError> {
    return readIfExists(env.licenseRecordPath, "read the license record").map((text) =>
        text === null ? EMPTY_RECORD : (JSON.parseWith(text, recordSchema) ?? EMPTY_RECORD),
    );
}

export function writeLicenseRecord(record: LicenseRecord): Result<void, FsError> {
    return writeAtomic(env.licenseRecordPath, JSON.stringify(record, null, 4) + "\n", "write the license record", 0o644);
}
