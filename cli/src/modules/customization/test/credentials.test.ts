import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";

import { z } from "zod";

import * as envModule from "../../../lib/env.ts";
import { HELPER_SECRET_PARTS, helperSecretFile } from "../../../test_support/helper_secret.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { captureLog } from "../../../test_support/log_capture.ts";
import { createCredentialSource } from "../../../lib/credential.ts";
import {
    createCredentialReader,
    modelKeySourceOpts,
    modelKeyValue,
    resolveCredentialReferences,
    type CredentialReader,
    type CredentialReaderOpts,
} from "../credentials.ts";

// The `env` kind reads the live environment through `readEnvCredentialVar` of env.ts. The test replaces that one
// reader, thus no test writes to `process.env`.
const ENV_VALUES: Record<string, string> = { GITHUB_TOKEN: "gh-token", NCBI_KEY: "ncbi-key" };
let readVar: Mock<typeof envModule.readEnvCredentialVar>;

beforeEach(() => {
    readVar = spyOn(envModule, "readEnvCredentialVar").mockImplementation((name) => ENV_VALUES[name]);
});
afterEach(() => {
    readVar.mockRestore();
});

const NO_STORED: CredentialReaderOpts["stored"] = { read: () => Promise.resolve(undefined) };

function readerOver(declarations: () => Record<string, unknown> | undefined, stored: CredentialReaderOpts["stored"] = NO_STORED): CredentialReader {
    return createCredentialReader({ declarations, stored });
}

describe("createCredentialReader", () => {
    test("a `stored` credential gives the value of the store, and the config holds no value", async () => {
        const reader = readerOver(() => ({ "lims-key": { kind: "stored" } }), {
            read: (name) => Promise.resolve(name === "lims-key" ? "typed-key" : undefined),
        });

        expect(await reader.read("lims-key")).toBe("typed-key");
    });

    test("an `env` credential gives the value of its variable", async () => {
        const reader = readerOver(() => ({ github: { kind: "env", var: "GITHUB_TOKEN" } }));

        expect(await reader.read("github")).toBe("gh-token");
        expect(readVar).toHaveBeenCalledWith("GITHUB_TOKEN");
    });

    test("a `command` credential gives the output of its helper command", async () => {
        const reader = readerOver(() => ({ lims: { kind: "command", command: "printf helper-token" } }));

        expect(await reader.read("lims")).toBe("helper-token");
    });

    // A reference fills an MCP `env` value as well as a header, and an `env` value can hold any text.
    test("a `command` or `env` credential gives a value with a space and a line break: an MCP env value is not a header", async () => {
        const serviceKey = '{\n  "type": "service_account",\n  "project_id": "lab one"\n}';
        const reader = readerOver(() => ({
            gcp: { kind: "command", command: `printf '%s' '${serviceKey}'` },
            ncbi: { kind: "env", var: "NCBI_KEY" },
        }));
        readVar.mockImplementation((name) => (name === "NCBI_KEY" ? "key with spaces" : undefined));

        expect(await reader.read("gcp")).toBe(serviceKey);
        expect(await reader.read("ncbi")).toBe("key with spaces");
    });

    test("a name that the config does not declare gives undefined", async () => {
        const reader = readerOver(() => ({ github: { kind: "env", var: "GITHUB_TOKEN" } }));

        expect(await reader.read("ncbi")).toBeUndefined();
        expect(await readerOver(() => undefined).read("github")).toBeUndefined();
    });

    test("a declaration that does not parse gives undefined", async () => {
        const reader = readerOver(() => ({ github: { kind: "vault", path: "x" } }));

        expect(await reader.read("github")).toBeUndefined();
    });

    test("a variable that is not set gives undefined", async () => {
        const reader = readerOver(() => ({ github: { kind: "env", var: "UNSET_TOKEN" } }));

        expect(await reader.read("github")).toBeUndefined();
    });

    test("a change of the declaration builds a new source, thus the next read uses the new variable", async () => {
        let declarations: Record<string, unknown> = { key: { kind: "env", var: "GITHUB_TOKEN" } };
        const reader = readerOver(() => declarations);

        expect(await reader.read("key")).toBe("gh-token");
        declarations = { key: { kind: "env", var: "NCBI_KEY" } };
        expect(await reader.read("key")).toBe("ncbi-key");
    });
});

describe("createCredentialReader — the log of a credential that gives no value", () => {
    /** A line of the log that a credential reader writes. */
    const credentialLogLine = z.looseObject({ msg: z.string(), credential: z.string().optional(), reason: z.string().optional() });

    test.each([
        [
            "a helper command that prints the secret on its stderr and exits 1",
            (file: string) => ({ kind: "command", command: `cat '${file}' >&2; exit 1` }),
            (command: string) => `credential command exited 1 (${command})`,
        ],
        [
            "an ExecCredential helper command that prints a raw secret",
            (file: string) => ({ kind: "command", command: `cat '${file}'`, format: "exec-credential" }),
            (command: string) => `credential command output is not valid ExecCredential JSON (${command})`,
        ],
    ])(
        "scenario: a failed helper command puts no output into a log — %s gives no value, and its log line holds the exit code or the kind of the failure, and no text of the secret",
        async (_name, declare, reason) => {
            const declaration = declare(helperSecretFile());
            const reader = readerOver(() => ({ lims: declaration }));
            const log = captureLog();

            const value = await reader.read("lims");
            await log.stop();

            expect(value).toBeUndefined();
            const failures = log.lines.map((line) => parsedJson(line, credentialLogLine)).filter((line) => line.msg === "a credential gave no value");
            expect(failures.map((line) => ({ credential: line.credential, reason: line.reason }))).toEqual([
                { credential: "lims", reason: reason(declaration.command) },
            ]);
            for (const line of log.lines) for (const part of HELPER_SECRET_PARTS) expect(line).not.toContain(part);
        },
    );
});

describe("resolveCredentialReferences", () => {
    const reader: CredentialReader = { read: (name) => Promise.resolve(name === "github" ? "gh-token" : undefined) };

    test("each reference becomes the value of its credential", async () => {
        expect(await resolveCredentialReferences("Bearer ${cred:github} and ${cred:github}", reader)).toBe("Bearer gh-token and gh-token");
    });

    test("a reference whose credential has no value becomes an empty string", async () => {
        expect(await resolveCredentialReferences("key=${cred:ncbi};", reader)).toBe("key=;");
    });

    test("text with no reference, or with a reference that does not close, stays as it is", async () => {
        expect(await resolveCredentialReferences("plain", reader)).toBe("plain");
        expect(await resolveCredentialReferences("Bearer ${cred:github", reader)).toBe("Bearer ${cred:github");
    });
});

describe("modelKeySourceOpts — the stored key of the model connection", () => {
    const ENDPOINT_A = { provider: "anthropic", baseURL: "https://api.anthropic.com/v1" } as const;
    const ENDPOINT_B = { provider: "anthropic", baseURL: "https://gw.corp/v1" } as const;

    /** The read of an account whose value is `value`. */
    function readOf(value: string | undefined): () => Promise<string | undefined> {
        return () => Promise.resolve(value);
    }

    test.each([
        ["the value of endpoint A", modelKeyValue(ENDPOINT_A, "sk-a"), "sk-a"],
        ["a value of endpoint A with its implied protocol written out", modelKeyValue({ ...ENDPOINT_A, protocol: "anthropic" }, "sk-a"), "sk-a"],
        ["a value of endpoint A with a trailing slash", modelKeyValue({ ...ENDPOINT_A, baseURL: "https://api.anthropic.com/v1/" }, "sk-a"), "sk-a"],
        ["the value of endpoint B", modelKeyValue(ENDPOINT_B, "sk-b"), undefined],
        ["a value of a different provider at the base URL of A", modelKeyValue({ ...ENDPOINT_A, provider: "anthropic-gw" }, "sk-a"), undefined],
        ["a value of a different protocol at the base URL of A", modelKeyValue({ ...ENDPOINT_A, protocol: "openai-compatible" }, "sk-a"), undefined],
        ["no value", undefined, undefined],
        ["a value that is the key alone, not JSON", "sk-a", undefined],
        ["JSON with no endpoint", JSON.stringify({ key: "sk-a" }), undefined],
        ["JSON with an empty key", JSON.stringify({ ...ENDPOINT_A, key: "" }), undefined],
        ["JSON with a protocol that is not known", JSON.stringify({ ...ENDPOINT_A, protocol: "gemini", key: "sk-a" }), undefined],
        ["the JSON null", "null", undefined],
    ])("the read on endpoint A of %s gives %p", async (_name, value, key) => {
        expect(await modelKeySourceOpts(ENDPOINT_A, readOf(value)).readStored()).toBe(key);
    });

    test("scenario: a runtime on the old endpoint reads no key of a new endpoint — a source on endpoint A over the value of endpoint B gives stored_key_absent", async () => {
        const source = createCredentialSource(
            { kind: "stored", scheme: "x-api-key" },
            modelKeySourceOpts(ENDPOINT_A, readOf(modelKeyValue(ENDPOINT_B, "sk-b"))),
        );

        expect((await source.get())._unsafeUnwrapErr()).toEqual({ type: "stored_key_absent" });
    });

    test("a read of the store that rejects gives stored_key_unreadable through the source", async () => {
        const cause = new Error("the Keychain is locked");
        const source = createCredentialSource(
            { kind: "stored", scheme: "x-api-key" },
            modelKeySourceOpts(ENDPOINT_A, () => Promise.reject(cause)),
        );

        expect((await source.get())._unsafeUnwrapErr()).toEqual({ type: "stored_key_unreadable", cause });
    });

    test("modelKeyValue holds the endpoint and the key, and no protocol when the endpoint names none", () => {
        expect(parsedJson(modelKeyValue(ENDPOINT_A, "sk-a"), z.json())).toEqual({
            provider: "anthropic",
            baseURL: "https://api.anthropic.com/v1",
            key: "sk-a",
        });
        expect(parsedJson(modelKeyValue({ ...ENDPOINT_B, protocol: "openai-compatible" }, "sk-b"), z.json())).toEqual({
            provider: "anthropic",
            baseURL: "https://gw.corp/v1",
            protocol: "openai-compatible",
            key: "sk-b",
        });
    });
});
