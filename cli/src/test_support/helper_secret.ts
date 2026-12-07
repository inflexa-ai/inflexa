import { onTestFinished } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A token of identifier characters: a JSON parse error of Bun quotes the whole identifier, thus each copy of it is a leak. */
const HELPER_SECRET = "ghs_Q3vX9kLmN2pR7sT4uW8yZ1aB5cD6eF0g";

/** The parts of {@link HELPER_SECRET} that a test looks for, because a message can quote a part of the secret. */
export const HELPER_SECRET_PARTS = ["ghs_", HELPER_SECRET.slice(4, 16), HELPER_SECRET.slice(16)];

/**
 * A file that holds {@link HELPER_SECRET}, until the end of the current test. A message of a failed command names the
 * command, thus a command that prints the file holds no part of the secret in its own text.
 */
export function helperSecretFile(): string {
    const folder = mkdtempSync(join(tmpdir(), "inflexa-helper-secret-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const path = join(folder, "token");
    writeFileSync(path, `${HELPER_SECRET}\n`);
    return path;
}
