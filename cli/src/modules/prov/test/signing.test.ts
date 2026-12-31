import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUIDv7 } from "bun";
import { err, ResultAsync } from "neverthrow";
import { z } from "zod";

import { computeChainHash, signHexDigest, verifyHexDigest } from "@inflexa-ai/prov-kernel";

import * as fs from "../../../lib/fs.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { damagedKeyMessage, loadOrGenerateKeypair, loadPublicKey, MAX_KEY_FILE_BYTES, resetSigningForTests } from "../signing.ts";

const CHILD = join(import.meta.dir, "../../../test_support/signing_child.ts");

const storedPair = z.object({ publicKey: z.looseObject({ x: z.string() }), privateKey: z.looseObject({ d: z.string() }) });

const tempDirs: string[] = [];

function useTempKeyDir(): string {
    const dir = join(tmpdir(), `prov-signing-test-${randomUUIDv7()}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "prov_key.json");
    resetSigningForTests(path);
    tempDirs.push(dir);
    return dir;
}

/** The path of a good key file in a new folder. The module holds no key in memory after it. */
async function storedKeyFile(): Promise<string> {
    const file = join(useTempKeyDir(), "prov_key.json");
    (await loadOrGenerateKeypair())._unsafeUnwrap();
    resetSigningForTests(file);
    return file;
}

async function publicX(key: CryptoKey): Promise<string | undefined> {
    return (await crypto.subtle.exportKey("jwk", key)).x;
}

/** Run a first start in a process that SIGKILLs itself at `call` of `node:fs`. */
async function killedFirstStart(file: string, call: "fsyncSync" | "linkSync", when: "before" | "after"): Promise<void> {
    const child = Bun.spawn([process.execPath, CHILD, file, call, when], { env: Bun.env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    // A child that fails for a different reason prints nothing, and one that got past the kill also prints the key.
    expect(await new Response(child.stdout).text()).toBe(`killed at ${call}\n`);
    expect(await child.exited).not.toBe(0);
}

async function readText(reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> }): Promise<string> {
    return new TextDecoder().decode((await reader.read()).value);
}

afterEach(() => {
    resetSigningForTests(null);
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("keypair lifecycle", () => {
    test("generates a keypair on first call and persists it", async () => {
        const dir = useTempKeyDir();
        const result = await loadOrGenerateKeypair();
        expect(result.isOk()).toBe(true);
        const raw = Bun.file(join(dir, "prov_key.json"));
        expect(await raw.exists()).toBe(true);
        const stored: unknown = await raw.json();
        expect(stored).toMatchObject({ publicKey: { kty: "OKP" } });
        expect(stored).toMatchObject({ publicKey: { crv: "Ed25519" } });
    });

    test("loads an existing keypair from disk", async () => {
        const dir = useTempKeyDir();
        const r1 = await loadOrGenerateKeypair();
        expect(r1.isOk()).toBe(true);
        resetSigningForTests(join(dir, "prov_key.json"));
        const r2 = await loadOrGenerateKeypair();
        expect(r2.isOk()).toBe(true);
        const hash = (await computeChainHash(null, "test"))._unsafeUnwrap();
        const sig1 = (await signHexDigest(r1._unsafeUnwrap().privateKey, hash))._unsafeUnwrap();
        const sig2 = (await signHexDigest(r2._unsafeUnwrap().privateKey, hash))._unsafeUnwrap();
        expect(sig1).toBe(sig2);
    });

    test.each([
        ["an empty file", ""],
        ["text that is not JSON", "not json"],
        ["JSON null", "null"],
        ["an empty object", "{}"],
        ["keys that are not objects", '{"publicKey":"x","privateKey":5}'],
        ["an array", "[]"],
        ["a number", "5"],
        ["the number zero", "0"],
        ["false", "false"],
        ["a string", '"x"'],
        ["JWKs of an unknown key type", '{"publicKey":{"kty":"BAD"},"privateKey":{"kty":"BAD"}}'],
    ])("a damaged key file is refused and kept: %s", async (_label, body) => {
        const file = join(useTempKeyDir(), "prov_key.json");
        writeFileSync(file, body);

        expect((await loadOrGenerateKeypair())._unsafeUnwrapErr().type).toBe("keypair_corrupt");
        expect((await loadPublicKey())._unsafeUnwrapErr().type).toBe("keypair_corrupt");

        expect(readFileSync(file, "utf8")).toBe(body);
        expect(readdirSync(dirname(file))).toEqual(["prov_key.json"]);
    });

    test("a key file with a byte that is not UTF-8 is refused and kept, also in a member that nothing reads", async () => {
        const file = join(useTempKeyDir(), "prov_key.json");
        (await loadOrGenerateKeypair())._unsafeUnwrap();
        const good = Buffer.from(readFileSync(file, "utf8").replace('"publicKey": {', '"publicKey": {"note":"~",'));
        const at = good.indexOf("~");
        expect(at).toBeGreaterThan(0);
        const bytes = Buffer.from(good);
        bytes[at] = 0xff;

        writeFileSync(file, good);
        resetSigningForTests(file);
        expect((await loadPublicKey())._unsafeUnwrap()).not.toBeNull();

        writeFileSync(file, bytes);
        resetSigningForTests(file);
        expect((await loadPublicKey())._unsafeUnwrapErr().type).toBe("keypair_corrupt");
        expect(Buffer.compare(readFileSync(file), bytes)).toBe(0);
    });

    test("a real key file that was cut short is refused and kept", async () => {
        const file = await storedKeyFile();
        const half = readFileSync(file, "utf8").slice(0, 120);
        writeFileSync(file, half);

        expect((await loadOrGenerateKeypair())._unsafeUnwrapErr().type).toBe("keypair_corrupt");
        expect(readFileSync(file, "utf8")).toBe(half);
    });

    test("the key file of a released version, with each member that WebCrypto exports, loads and stays as it is", async () => {
        const file = join(useTempKeyDir(), "prov_key.json");
        const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
        const publicKey = await crypto.subtle.exportKey("jwk", pair.publicKey);
        const body = JSON.stringify({ publicKey, privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey) }, null, 2);
        expect(Object.keys(publicKey)).toContain("key_ops");
        writeFileSync(file, body);

        const loaded = (await loadOrGenerateKeypair())._unsafeUnwrap();
        expect(loaded.publicJwk).toEqual({ kty: "OKP", crv: "Ed25519", x: publicKey.x ?? "" });
        expect(readFileSync(file, "utf8")).toBe(body);
    });

    // Windows gives ENOENT here, and then the first write of a key fails.
    test.skipIf(process.platform === "win32")("a file at the place of the config folder is a damaged key, not an absent one", async () => {
        const folder = join(useTempKeyDir(), "config");
        writeFileSync(folder, "");
        resetSigningForTests(join(folder, "prov_key.json"));
        expect((await loadPublicKey())._unsafeUnwrapErr().type).toBe("keypair_corrupt");
    });

    test("a public key that no verifier of the log accepts is refused and kept", async () => {
        const file = await storedKeyFile();
        const good = storedPair.parse(await Bun.file(file).json());
        const { x } = good.publicKey;
        // The last character of `x` holds 4 bits of the key and 2 pad bits, thus the next letter is the same key.
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        const padBits = x.slice(0, -1) + (alphabet[alphabet.indexOf(x.slice(-1)) + 1] ?? "");

        // Two points of small order: the neutral element, and one of order 4.
        const smallOrder = ["AQ".padEnd(43, "A"), "A".repeat(43)];

        for (const other of [`${x}=`, padBits, ...smallOrder]) {
            const body = JSON.stringify({ ...good, publicKey: { ...good.publicKey, x: other } });
            writeFileSync(file, body);
            resetSigningForTests(file);

            expect((await loadOrGenerateKeypair())._unsafeUnwrapErr().type).toBe("keypair_corrupt");
            expect((await loadPublicKey())._unsafeUnwrapErr().type).toBe("keypair_corrupt");
            expect(readFileSync(file, "utf8")).toBe(body);
        }
    });

    test("a key file at the bound loads, and one byte more is refused and kept", async () => {
        const file = await storedKeyFile();
        // The padding is before the pair, thus a read that stops early loses the pair.
        const body = readFileSync(file, "utf8").padStart(MAX_KEY_FILE_BYTES);
        writeFileSync(file, body);
        expect((await loadPublicKey())._unsafeUnwrap()).not.toBeNull();

        resetSigningForTests(file);
        writeFileSync(file, `${body} `);
        const error = (await loadOrGenerateKeypair())._unsafeUnwrapErr();
        if (error.type !== "keypair_corrupt") throw new Error(`unexpected error ${error.type}`);
        expect(damagedKeyMessage(error)).toContain(`${file} is damaged: it is larger than 65536 bytes.`);
        expect(readFileSync(file, "utf8")).toBe(`${body} `);
    });

    test.skipIf(process.platform === "win32")(
        "a FIFO at the key path is refused with no wait",
        () => {
            const file = join(useTempKeyDir(), "prov_key.json");
            expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0);
            // In a child: a synchronous open that waits also stops the timer of this test.
            const child = Bun.spawnSync([process.execPath, CHILD, file, "refused"], { env: Bun.env, timeout: 10_000 });
            expect(child.stdout.toString()).toBe("keypair_corrupt\n");
        },
        30_000,
    );

    test.skipIf(process.platform === "win32")("a link to a key file is followed, and a link that leads nowhere is refused and kept", async () => {
        const good = await storedKeyFile();
        const link = join(useTempKeyDir(), "prov_key.json");
        symlinkSync(good, link);
        expect((await loadPublicKey())._unsafeUnwrap()).not.toBeNull();

        resetSigningForTests(link);
        rmSync(good);
        for (const load of [loadPublicKey, loadOrGenerateKeypair]) {
            const error = (await load())._unsafeUnwrapErr();
            if (error.type !== "keypair_corrupt") throw new Error(`unexpected error ${error.type}`);
            expect(damagedKeyMessage(error)).toContain(`${link} cannot be read (ENOENT)`);
        }
        expect(readdirSync(dirname(link))).toEqual(["prov_key.json"]);
        expect(existsSync(good)).toBe(false);
    });

    test("two halves of different keys are refused, also when both name the same `x`", async () => {
        const file = await storedKeyFile();
        const good = storedPair.parse(await Bun.file(file).json());
        const other = storedPair.parse(await Bun.file(await storedKeyFile()).json());

        for (const privateKey of [other.privateKey, { ...good.privateKey, d: other.privateKey.d }]) {
            const body = JSON.stringify({ publicKey: good.publicKey, privateKey });
            writeFileSync(file, body);
            resetSigningForTests(file);

            expect((await loadOrGenerateKeypair())._unsafeUnwrapErr().type).toBe("keypair_corrupt");
            expect(readFileSync(file, "utf8")).toBe(body);
        }
    });

    test("a key with a wrong member is damaged, and its message does not say that the file cannot be read", async () => {
        const file = await storedKeyFile();
        const good = storedPair.parse(await Bun.file(file).json());
        writeFileSync(file, JSON.stringify({ ...good, privateKey: { ...good.privateKey, key_ops: "sign" } }));
        resetSigningForTests(file);

        const error = (await loadOrGenerateKeypair())._unsafeUnwrapErr();
        if (error.type !== "keypair_corrupt") throw new Error(`unexpected error ${error.type}`);
        expect(damagedKeyMessage(error)).toContain(`${file} is damaged`);
    });

    test("a key path that does not read as a file is refused and kept", async () => {
        const file = join(useTempKeyDir(), "prov_key.json");
        mkdirSync(file);

        expect((await loadPublicKey())._unsafeUnwrapErr().type).toBe("keypair_corrupt");
        const error = (await loadOrGenerateKeypair())._unsafeUnwrapErr();
        if (error.type !== "keypair_corrupt") throw new Error(`unexpected error ${error.type}`);
        // Windows does not open a folder, thus its message gives the code of the system.
        if (process.platform !== "win32") expect(damagedKeyMessage(error)).toContain(`${file} is damaged: it is not a regular file.`);
        expect(statSync(file).isDirectory()).toBe(true);
    });

    test.skipIf(process.platform === "win32")("the message of a refusal has no control character of the path", async () => {
        const file = join(useTempKeyDir(), "\x1b[31mkey.json");
        writeFileSync(file, "not json");
        resetSigningForTests(file);

        const error = (await loadPublicKey())._unsafeUnwrapErr();
        expect(damagedKeyMessage(error)).toContain("key.json is damaged.");
        expect(damagedKeyMessage(error)).not.toContain("\x1b");
    });

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "a key file with no read permission is refused and kept, and the message names the cause",
        async () => {
            const file = await storedKeyFile();
            const before = readFileSync(file, "utf8");
            chmodSync(file, 0o000);

            const error = (await loadOrGenerateKeypair())._unsafeUnwrapErr();
            if (error.type !== "keypair_corrupt") throw new Error(`unexpected error ${error.type}`);
            expect(damagedKeyMessage(error)).toContain(`${file} cannot be read (EACCES)`);

            chmodSync(file, 0o600);
            expect(readFileSync(file, "utf8")).toBe(before);
            expect((await loadOrGenerateKeypair()).isOk()).toBe(true);
        },
    );

    test("a key file that appears during the generation wins, and a damaged one is refused and kept", async () => {
        const winner = readFileSync(await storedKeyFile(), "utf8");
        for (const body of [winner, "not json"]) {
            const file = join(useTempKeyDir(), "prov_key.json");
            // The load generates only after its read found no file, thus this write lands between the read and the link.
            const generate = crypto.subtle.generateKey.bind(crypto.subtle);
            const appear = (): Promise<CryptoKeyPair> => {
                writeFileSync(file, body);
                return generate("Ed25519", true, ["sign", "verify"]);
            };
            // SAFETY: a mock has one type for all overloads, and the load calls only the overload that gives a pair.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the same reason
            const appears = spyOn(crypto.subtle, "generateKey").mockImplementationOnce(appear as never);

            try {
                const loaded = await loadOrGenerateKeypair();
                expect(appears).toHaveBeenCalledTimes(1);
                expect(readFileSync(file, "utf8")).toBe(body);
                if (body === winner) expect(await publicX(loaded._unsafeUnwrap().publicKey)).toBe(parsedJson(winner, storedPair).publicKey.x);
                else expect(loaded._unsafeUnwrapErr().type).toBe("keypair_corrupt");
            } finally {
                appears.mockRestore();
            }
        }
    });

    test("a kill during the first write leaves no key file, and the next start makes a key", async () => {
        for (const call of ["fsyncSync", "linkSync"] as const) {
            const file = join(useTempKeyDir(), "prov_key.json");
            await killedFirstStart(file, call, "before");

            expect(existsSync(file)).toBe(false);
            expect((await loadOrGenerateKeypair()).isOk()).toBe(true);
        }
    }, 30_000);

    test("a kill directly after the key file has its name leaves a complete key", async () => {
        const file = join(useTempKeyDir(), "prov_key.json");
        await killedFirstStart(file, "linkSync", "after");

        const body = readFileSync(file, "utf8");
        const loaded = (await loadOrGenerateKeypair())._unsafeUnwrap();
        expect(await publicX(loaded.publicKey)).toBe(parsedJson(body, storedPair).publicKey.x);
        expect(readFileSync(file, "utf8")).toBe(body);
    }, 30_000);

    test("a new key signs nothing until its folder is on the disk, also with loads at one time and when a load comes again", async () => {
        const file = join(useTempKeyDir(), "prov_key.json");
        const cause = new Error("the drive did not write its cache");
        const sync = spyOn(fs, "syncFolderResult").mockImplementation((_dir, op) => err({ type: "io_failed", op, cause }));
        try {
            for (let round = 0; round < 2; round++) {
                const loads = await Promise.all(Array.from({ length: 4 }, () => loadOrGenerateKeypair()));
                expect(loads.map((load) => load._unsafeUnwrapErr())).toEqual(loads.map(() => ({ type: "keypair_generation_failed", cause })));
            }
        } finally {
            sync.mockRestore();
        }
        const { publicKey } = (await loadOrGenerateKeypair())._unsafeUnwrap();
        expect(await publicX(publicKey)).toBe(parsedJson(readFileSync(file, "utf8"), storedPair).publicKey.x);
    });

    test("a process that takes the new key of another process syncs the folder before it signs", async () => {
        const body = readFileSync(await storedKeyFile(), "utf8");
        const file = join(useTempKeyDir(), "prov_key.json");
        // The write makes the folder first, thus the key of the other process comes between the read and the link.
        const mkdir = spyOn(nodeFs, "mkdirSync").mockImplementationOnce(() => {
            writeFileSync(file, body);
            return undefined;
        });
        const sync = spyOn(fs, "syncFolderResult");
        try {
            const { publicKey } = (await loadOrGenerateKeypair())._unsafeUnwrap();
            expect(await publicX(publicKey)).toBe(parsedJson(body, storedPair).publicKey.x);
            expect(sync.mock.calls.map(([dir]) => dir)).toEqual([dirname(file)]);
        } finally {
            mkdir.mockRestore();
            sync.mockRestore();
        }
    });

    test("scenario: Another load makes the key (a load that finds the key of another process while the first one still generates)", async () => {
        const body = readFileSync(await storedKeyFile(), "utf8");
        const file = join(useTempKeyDir(), "prov_key.json");
        const generation = Promise.withResolvers<never>();
        const started = Promise.withResolvers<undefined>();
        const generate = spyOn(crypto.subtle, "generateKey").mockImplementationOnce(() => {
            started.resolve(undefined);
            return generation.promise;
        });
        const sync = spyOn(fs, "syncFolderResult");
        try {
            const first = loadOrGenerateKeypair();
            await started.promise;
            writeFileSync(file, body);

            const { publicKey } = (await loadOrGenerateKeypair())._unsafeUnwrap();
            expect(await publicX(publicKey)).toBe(parsedJson(body, storedPair).publicKey.x);
            expect(sync.mock.calls.map(([dir]) => dir)).toEqual([dirname(file)]);

            const cause = new Error("the generation failed");
            generation.reject(cause);
            expect((await first)._unsafeUnwrapErr()).toEqual({ type: "keypair_generation_failed", cause });
        } finally {
            generate.mockRestore();
            sync.mockRestore();
        }
    });

    test("scenario: Another load makes the key (a load that finds the key of another process while the first one still looks for a link)", async () => {
        const body = readFileSync(await storedKeyFile(), "utf8");
        const file = join(useTempKeyDir(), "prov_key.json");
        const looks = Promise.withResolvers<undefined>();
        const answer = Promise.withResolvers<boolean>();
        const link = spyOn(fs, "isLink").mockImplementationOnce(() => {
            looks.resolve(undefined);
            return ResultAsync.fromSafePromise(answer.promise);
        });
        const sync = spyOn(fs, "syncFolderResult");
        try {
            const first = loadOrGenerateKeypair();
            await looks.promise;
            writeFileSync(file, body);

            const { publicKey } = (await loadOrGenerateKeypair())._unsafeUnwrap();
            expect(sync.mock.calls.map(([dir]) => dir)).toEqual([dirname(file)]);

            answer.resolve(false);
            for (const key of [publicKey, (await first)._unsafeUnwrap().publicKey]) expect(await publicX(key)).toBe(parsedJson(body, storedPair).publicKey.x);
        } finally {
            link.mockRestore();
            sync.mockRestore();
        }
    });

    test("processes that start together with no key file all use the one key of the file", async () => {
        const file = join(useTempKeyDir(), "prov_key.json");
        const children = Array.from({ length: 4 }, () =>
            Bun.spawn([process.execPath, CHILD, file], { env: Bun.env, stdin: "pipe", stdout: "pipe", stderr: "inherit" }),
        );
        const outputs = children.map((child) => child.stdout.getReader());
        // Each child says that it is loaded, then waits, thus the loads start together.
        for (const output of outputs) expect(await readText(output)).toBe("ready\n");
        for (const child of children) {
            await child.stdin.write("go\n");
            await child.stdin.end();
        }
        const keys = await Promise.all(outputs.map(readText));

        const { x } = storedPair.parse(await Bun.file(file).json()).publicKey;
        expect(keys).toEqual(children.map(() => `${x}\n`));
        expect(readdirSync(dirname(file))).toEqual(["prov_key.json"]);
    }, 30_000);

    test("loadPublicKey returns null when no file exists", async () => {
        const dir = useTempKeyDir();
        expect((await loadPublicKey())._unsafeUnwrap()).toBeNull();
        expect(readdirSync(dir)).toEqual([]);
    });
});

describe("chain hash computation", () => {
    test("initial chain hash uses SHA-256 of empty as the seed", async () => {
        const h = (await computeChainHash(null, "hello"))._unsafeUnwrap();
        expect(h).toHaveLength(64);
        expect((await computeChainHash(null, "hello"))._unsafeUnwrap()).toBe(h);
    });

    test("different provenance JSON produces a different chain hash", async () => {
        const h1 = (await computeChainHash(null, '{"a":1}'))._unsafeUnwrap();
        const h2 = (await computeChainHash(null, '{"a":2}'))._unsafeUnwrap();
        expect(h1).not.toBe(h2);
    });

    test("chaining from a previous hash differs from the initial seed", async () => {
        const h1 = (await computeChainHash(null, "first"))._unsafeUnwrap();
        const h2 = (await computeChainHash(h1, "second"))._unsafeUnwrap();
        const hAlt = (await computeChainHash(null, "second"))._unsafeUnwrap();
        expect(h2).not.toBe(hAlt);
    });
});

describe("sign and verify", () => {
    test("round-trip: sign then verify succeeds", async () => {
        useTempKeyDir();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const hash = (await computeChainHash(null, '{"provenance":"data"}'))._unsafeUnwrap();
        const sig = (await signHexDigest(kp.privateKey, hash))._unsafeUnwrap();
        expect(sig).toHaveLength(128);
        const valid = (await verifyHexDigest(kp.publicKey, sig, hash))._unsafeUnwrap();
        expect(valid).toBe(true);
    });

    test("tampered chain hash fails verification", async () => {
        useTempKeyDir();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const hash = (await computeChainHash(null, "original"))._unsafeUnwrap();
        const sig = (await signHexDigest(kp.privateKey, hash))._unsafeUnwrap();
        const tampered = (await computeChainHash(null, "modified"))._unsafeUnwrap();
        const valid = (await verifyHexDigest(kp.publicKey, sig, tampered))._unsafeUnwrap();
        expect(valid).toBe(false);
    });

    test("Ed25519 signature is deterministic", async () => {
        useTempKeyDir();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const hash = (await computeChainHash(null, "deterministic"))._unsafeUnwrap();
        const sig1 = (await signHexDigest(kp.privateKey, hash))._unsafeUnwrap();
        const sig2 = (await signHexDigest(kp.privateKey, hash))._unsafeUnwrap();
        expect(sig1).toBe(sig2);
    });
});
