import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUIDv7 } from "bun";
import { z } from "zod";

import { computeChainHash, signHexDigest, verifyHexDigest } from "@inflexa-ai/prov-kernel";

import { parsedJson } from "../../../test_support/json.ts";
import { damagedKeyMessage, loadOrGenerateKeypair, loadPublicKey, resetSigningForTests } from "../signing.ts";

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

    test("a real key file that was cut short is refused and kept", async () => {
        const file = await storedKeyFile();
        const half = readFileSync(file, "utf8").slice(0, 120);
        writeFileSync(file, half);

        expect((await loadOrGenerateKeypair())._unsafeUnwrapErr().type).toBe("keypair_corrupt");
        expect(readFileSync(file, "utf8")).toBe(half);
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

    test("a key path that does not read as a file is refused and kept", async () => {
        const file = join(useTempKeyDir(), "prov_key.json");
        mkdirSync(file);

        expect((await loadOrGenerateKeypair())._unsafeUnwrapErr().type).toBe("keypair_corrupt");
        expect((await loadPublicKey())._unsafeUnwrapErr().type).toBe("keypair_corrupt");
        expect(statSync(file).isDirectory()).toBe(true);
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
            // The load reads the absent file before its first await, thus this write lands before the link of the new key.
            const load = loadOrGenerateKeypair();
            writeFileSync(file, body);

            const loaded = await load;
            expect(readFileSync(file, "utf8")).toBe(body);
            if (body === winner) expect(await publicX(loaded._unsafeUnwrap().publicKey)).toBe(parsedJson(winner, storedPair).publicKey.x);
            else expect(loaded._unsafeUnwrapErr().type).toBe("keypair_corrupt");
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
