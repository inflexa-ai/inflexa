import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { acquireFileLock, holdsFileLock, releaseFileLock } from "../../../lib/lock.ts";
import {
    createMcpOAuthProvider,
    createMcpTokenStore,
    readMcpSignInId,
    sharedMcpTokenStore,
    takeMcpSignIn,
    type McpTokenEntry,
    type McpTokenStore,
    type McpTokenStoreOpts,
} from "../mcp_tokens.ts";

const ENDPOINT = "https://lims.example/mcp";
const ENTRY: McpTokenEntry = { tokens: { access_token: "at-1", token_type: "Bearer" } };

type FakeSecurity = {
    readonly run: NonNullable<McpTokenStoreOpts["security"]>;
    readonly calls: { readonly args: readonly string[]; readonly stdin?: string }[];
    readonly items: Map<string, string>;
};

/**
 * A `security` stand-in over an in-memory Keychain, keyed by account. It reads the `-i` command line that the store
 * writes on the standard input. With `refuseWrites`, each write fails, as a locked Keychain does.
 */
function fakeSecurity(opts: { readonly refuseWrites?: boolean } = {}): FakeSecurity {
    const calls: FakeSecurity["calls"] = [];
    const items = new Map<string, string>();
    const accountOf = (args: readonly string[]): string => args[args.indexOf("-a") + 1] ?? "";
    const run: FakeSecurity["run"] = (args, stdin) => {
        calls.push({ args, stdin });
        if (args[0] === "-i") {
            if (opts.refuseWrites === true || stdin === undefined) return Promise.resolve({ exitCode: 1, stdout: "" });
            const words = stdin.trim().split(" ");
            const account = (words[words.indexOf("-a") + 1] ?? "").slice(1, -1);
            items.set(account, Buffer.from(words[words.indexOf("-X") + 1] ?? "", "hex").toString("utf8"));
            return Promise.resolve({ exitCode: 0, stdout: "" });
        }
        if (args[0] === "find-generic-password") {
            const value = items.get(accountOf(args));
            return Promise.resolve(value === undefined ? { exitCode: 44, stdout: "" } : { exitCode: 0, stdout: `${value}\n` });
        }
        if (args[0] === "delete-generic-password") return Promise.resolve({ exitCode: items.delete(accountOf(args)) ? 0 : 44, stdout: "" });
        return Promise.resolve({ exitCode: 1, stdout: "" });
    };
    return { run, calls, items };
}

function writeEntry(store: McpTokenStore, endpoint: string, entry: McpTokenEntry): Promise<void> {
    return store.update(endpoint, () => ({ action: "write", entry, result: undefined }));
}

function removeEntry(store: McpTokenStore, endpoint: string): Promise<void> {
    return store.update(endpoint, () => ({ action: "delete", result: undefined }));
}

let dir = "";
let filePath = "";
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inflexa-mcp-tokens-"));
    filePath = join(dir, "data", "mcp-tokens.json");
});
afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

/** The token file as the store writes it: the JSON of each entry, keyed by endpoint. */
const TokenFileSchema = z.record(z.string(), z.string());
const EntrySchema = z.looseObject({ tokens: z.looseObject({ access_token: z.string(), token_type: z.string() }).optional() });

function fileEntries(): Record<string, unknown> {
    const file = existsSync(filePath) ? (JSON.parseWith(readFileSync(filePath, "utf8"), TokenFileSchema) ?? {}) : {};
    return Object.fromEntries(Object.entries(file).map(([endpoint, text]) => [endpoint, JSON.parseWith(text, EntrySchema)]));
}

describe("createMcpTokenStore on macOS", () => {
    test("a write goes to the Keychain as hexadecimal on the standard input, and the file holds nothing", async () => {
        const security = fakeSecurity();
        const store = createMcpTokenStore({ platform: "darwin", filePath, security: security.run });

        await writeEntry(store, ENDPOINT, ENTRY);

        const write = security.calls.find((call) => call.args[0] === "-i");
        const hex = Buffer.from(JSON.stringify(ENTRY), "utf8").toString("hex");
        expect(write?.stdin).toBe(`add-generic-password -U -s inflexa-mcp -a "${ENDPOINT}" -X ${hex}\n`);
        expect(security.calls.flatMap((call) => call.args).join(" ")).not.toContain("at-1");
        expect(fileEntries()).toEqual({});
        expect(await store.read(ENDPOINT)).toEqual(ENTRY);
    });

    test("an endpoint with a quote never reaches `security`, and its entry goes to the file", async () => {
        const security = fakeSecurity();
        const store = createMcpTokenStore({ platform: "darwin", filePath, security: security.run });
        const endpoint = 'https://lims.example/mcp" -s other';

        await writeEntry(store, endpoint, ENTRY);

        expect(security.calls).toEqual([]);
        expect(fileEntries()).toEqual({ [endpoint]: ENTRY });
        expect(await store.read(endpoint)).toEqual(ENTRY);
        expect(security.calls).toEqual([]);
    });

    test("a write that the Keychain refuses goes to a 0600 file, and the next read finds it", async () => {
        const store = createMcpTokenStore({ platform: "darwin", filePath, security: fakeSecurity({ refuseWrites: true }).run });

        await writeEntry(store, ENDPOINT, ENTRY);

        expect(statSync(filePath).mode & 0o777).toBe(0o600);
        expect(fileEntries()).toEqual({ [ENDPOINT]: ENTRY });
        expect(await store.read(ENDPOINT)).toEqual(ENTRY);
    });

    test("a Keychain write removes an older entry of the same endpoint from the file", async () => {
        const security = fakeSecurity({ refuseWrites: true });
        await writeEntry(createMcpTokenStore({ platform: "darwin", filePath, security: security.run }), ENDPOINT, ENTRY);

        await writeEntry(createMcpTokenStore({ platform: "darwin", filePath, security: fakeSecurity().run }), ENDPOINT, ENTRY);

        expect(fileEntries()).toEqual({});
    });

    test("remove deletes the entry from the Keychain and from the file", async () => {
        const security = fakeSecurity();
        const store = createMcpTokenStore({ platform: "darwin", filePath, security: security.run });
        await writeEntry(store, ENDPOINT, ENTRY);
        await writeEntry(
            createMcpTokenStore({ platform: "darwin", filePath, security: fakeSecurity({ refuseWrites: true }).run }),
            "https://other.example/mcp",
            ENTRY,
        );
        await writeEntry(createMcpTokenStore({ platform: "darwin", filePath, security: fakeSecurity({ refuseWrites: true }).run }), ENDPOINT, ENTRY);

        await removeEntry(store, ENDPOINT);

        expect(security.items.has(ENDPOINT)).toBe(false);
        expect(fileEntries()).toEqual({ "https://other.example/mcp": ENTRY });
        expect(await store.read(ENDPOINT)).toBeUndefined();
    });

    test("Keychain read errors fall back to the file while delete errors fail remove only", async () => {
        const lockedReadAndDelete: NonNullable<McpTokenStoreOpts["security"]> = (args) => {
            if (args[0] === "find-generic-password" || args[0] === "delete-generic-password") {
                return Promise.resolve({ exitCode: 36, stdout: "" });
            }
            return Promise.resolve({ exitCode: 1, stdout: "" });
        };
        const store = createMcpTokenStore({ platform: "darwin", filePath, security: lockedReadAndDelete });
        // A locked Keychain still lets write fall back to the 0600 file and read recover that file value.
        await writeEntry(store, ENDPOINT, ENTRY);
        expect(await store.read(ENDPOINT)).toEqual(ENTRY);
        expect(z.uuidv7().safeParse(await readMcpSignInId(store, ENDPOINT)).success).toBe(true);
        // A delete failure still throws so logout and rm report failure.
        await expect(removeEntry(store, ENDPOINT)).rejects.toThrow("Keychain delete failed (exit 36)");
    });

    test("a sign-in written to the file while the Keychain is locked wins after the Keychain unlocks", async () => {
        const items = new Map<string, string>();
        let locked = false;
        const security: NonNullable<McpTokenStoreOpts["security"]> = (args, stdin) => {
            const account = args[args.indexOf("-a") + 1] ?? "";
            if (locked) return Promise.resolve({ exitCode: 36, stdout: "" });
            if (args[0] === "-i" && stdin !== undefined) {
                const words = stdin.trim().split(" ");
                const key = (words[words.indexOf("-a") + 1] ?? "").slice(1, -1);
                items.set(key, Buffer.from(words[words.indexOf("-X") + 1] ?? "", "hex").toString("utf8"));
                return Promise.resolve({ exitCode: 0, stdout: "" });
            }
            if (args[0] === "find-generic-password") {
                const value = items.get(account);
                return Promise.resolve(value === undefined ? { exitCode: 44, stdout: "" } : { exitCode: 0, stdout: `${value}\n` });
            }
            if (args[0] === "delete-generic-password") return Promise.resolve({ exitCode: items.delete(account) ? 0 : 44, stdout: "" });
            return Promise.resolve({ exitCode: 1, stdout: "" });
        };
        const store = createMcpTokenStore({ platform: "darwin", filePath, security });
        await writeEntry(store, ENDPOINT, { tokens: { access_token: "old-a", token_type: "Bearer" }, signInId: "sign-in-a" });

        locked = true;
        await writeEntry(store, ENDPOINT, { tokens: { access_token: "new-b", token_type: "Bearer" }, signInId: "sign-in-b" });

        // Keychain opens again while old-a is still stored in it: the newer file entry new-b must win.
        locked = false;
        expect(await store.read(ENDPOINT)).toMatchObject({ tokens: { access_token: "new-b" }, signInId: "sign-in-b" });
        expect(await readMcpSignInId(store, ENDPOINT)).toBe("sign-in-b");
    });
});

describe("createMcpTokenStore on Linux", () => {
    test("the file holds each entry, and the store never runs `security`", async () => {
        const security = fakeSecurity();
        const store = createMcpTokenStore({ platform: "linux", filePath, security: security.run });

        await writeEntry(store, ENDPOINT, ENTRY);

        expect(security.calls).toEqual([]);
        expect(statSync(filePath).mode & 0o777).toBe(0o600);
        expect(await store.read(ENDPOINT)).toEqual(ENTRY);
        expect(await store.read("https://copy.example/mcp")).toBeUndefined();

        await removeEntry(store, ENDPOINT);

        expect(await store.read(ENDPOINT)).toBeUndefined();
        expect(security.calls).toEqual([]);
    });

    test("serializes concurrent writers across processes and reclaims a dead holder lock", async () => {
        const script = `
            import ${JSON.stringify(join(import.meta.dir, "../../../extensions/index.ts"))};
            import { createMcpTokenStore } from ${JSON.stringify(join(import.meta.dir, "../mcp_tokens.ts"))};
            const [filePath, endpoint, token] = process.argv.slice(1);
            const store = createMcpTokenStore({ platform: "linux", filePath });
            for (let i = 0; i < 8; i += 1) {
                await store.update(endpoint, () => ({
                    action: "write",
                    entry: { tokens: { access_token: token + "-" + i, token_type: "Bearer" }, signInId: token + "-" + i },
                    result: undefined,
                }));
            }
        `;
        const runChild = (endpoint: string, token: string) =>
            Bun.spawn({
                cmd: [process.execPath, "-e", script, filePath, endpoint, token],
                env: {
                    INFLEXA_TEST_SANDBOX: "1",
                    INFLEXA_DATA_DIR: dir,
                    XDG_DATA_HOME: dir,
                    XDG_CONFIG_HOME: dir,
                },
                stdout: "inherit",
                stderr: "inherit",
            }).exited;
        const [exitA, exitB] = await Promise.all([runChild("https://a.example/mcp", "tok-a"), runChild("https://b.example/mcp", "tok-b")]);
        expect(exitA).toBe(0);
        expect(exitB).toBe(0);

        const store = createMcpTokenStore({ platform: "linux", filePath });
        expect(await store.read("https://a.example/mcp")).toMatchObject({ tokens: { access_token: "tok-a-7" } });
        expect(await store.read("https://b.example/mcp")).toMatchObject({ tokens: { access_token: "tok-b-7" } });

        // A lock left by an exited process is reclaimed on the next write.
        const deadPid = Bun.spawnSync(["true"]).pid;
        writeFileSync(`${filePath}.lock`, JSON.stringify({ pid: deadPid, machine: null, host: null, start: null }) + "\n");
        await writeEntry(store, "https://c.example/mcp", ENTRY);
        expect(await store.read("https://c.example/mcp")).toEqual(ENTRY);
    });

    test("detects lost file lock ownership when the lock record changes", async () => {
        const lockPath = `${filePath}.lock`;
        const acquired = await acquireFileLock(lockPath, { createParent: true });
        expect(acquired.isOk()).toBe(true);
        const lock = acquired._unsafeUnwrap();
        try {
            expect(holdsFileLock(lock)._unsafeUnwrap()).toBe(true);
            writeFileSync(lockPath, JSON.stringify({ pid: process.pid, machine: null, host: null, start: null, token: "other" }) + "\n");
            expect(holdsFileLock(lock)._unsafeUnwrap()).toBe(false);
        } finally {
            releaseFileLock(lock);
        }
    });
});

describe("createMcpOAuthProvider", () => {
    function linuxStore(): McpTokenStore {
        return createMcpTokenStore({ platform: "linux", filePath });
    }

    test("saved tokens read back, and the registration that a save keeps beside them stays", async () => {
        const store = linuxStore();
        await writeEntry(store, ENDPOINT, { signInId: "s-1" });
        const provider = createMcpOAuthProvider({ server: "lims", url: ENDPOINT, store, signInId: "s-1" });

        await provider.saveClientInformation?.({ client_id: "c-1" });
        await provider.saveTokens({ access_token: "at-2", token_type: "Bearer" });

        expect(await provider.tokens()).toEqual({ access_token: "at-2", token_type: "Bearer" });
        expect(await provider.clientInformation()).toEqual({ client_id: "c-1" });
    });

    test("an interactive sign-in keeps its registration in memory until saveTokens writes one complete entry", async () => {
        const store = linuxStore();
        const first = createMcpOAuthProvider({ server: "lims", url: ENDPOINT, store, redirectUrl: "http://127.0.0.1:4100/callback" });
        await first.saveClientInformation?.({ client_id: "c-a" });
        await first.saveTokens({ access_token: "at-a", token_type: "Bearer" });
        const signInA = await readMcpSignInId(store, ENDPOINT);

        // An abandoned interactive sign-in leaves sign-in A's tokens and client registration intact.
        const abandoned = createMcpOAuthProvider({ server: "lims", url: ENDPOINT, store, redirectUrl: "http://127.0.0.1:4200/callback" });
        expect(await abandoned.tokens()).toBeUndefined();
        expect(await abandoned.clientInformation()).toBeUndefined();
        await abandoned.saveClientInformation?.({ client_id: "c-abandoned" });
        expect(await abandoned.clientInformation()).toEqual({ client_id: "c-abandoned" });
        expect(await store.read(ENDPOINT)).toMatchObject({
            clientInformation: { client_id: "c-a" },
            tokens: { access_token: "at-a" },
            signInId: signInA,
        });

        // A logout during an interactive sign-in still persists B's client registration with B's tokens.
        await takeMcpSignIn(store, ENDPOINT);
        await abandoned.saveTokens({ access_token: "at-b", token_type: "Bearer" });
        const storedB = await store.read(ENDPOINT);
        expect(storedB?.clientInformation).toEqual({ client_id: "c-abandoned" });
        expect(storedB?.tokens).toEqual({ access_token: "at-b", token_type: "Bearer" });
        expect(storedB?.signInId).not.toBe(signInA);
    });

    test("a provider of another URL reads no token of this URL", async () => {
        const store = linuxStore();
        await createMcpOAuthProvider({ server: "lims", url: ENDPOINT, store, redirectUrl: "http://127.0.0.1:4100/callback" }).saveTokens({
            access_token: "at-3",
            token_type: "Bearer",
        });

        await expect(createMcpOAuthProvider({ server: "lims-copy", url: "https://copy.example/mcp", store, signInId: null }).tokens()).rejects.toMatchObject({
            name: "SignInRequired",
        });
    });

    test("sharedMcpTokenStore returns one instance", () => {
        expect(sharedMcpTokenStore()).toBe(sharedMcpTokenStore());
    });

    test("two store instances on the same file do not let a late refresh overwrite a newer sign-in, and dropped tokens are revoked", async () => {
        const storeA = createMcpTokenStore({ platform: "linux", filePath });
        const storeB = createMcpTokenStore({ platform: "linux", filePath });
        const interactiveA = createMcpOAuthProvider({ server: "lims", url: ENDPOINT, store: storeA, redirectUrl: "http://127.0.0.1:4100/callback" });
        const interactiveB = createMcpOAuthProvider({ server: "lims", url: ENDPOINT, store: storeB, redirectUrl: "http://127.0.0.1:4200/callback" });
        await interactiveA.saveClientInformation?.({ client_id: "client-a" });
        await interactiveA.saveTokens({ access_token: "a-1", token_type: "Bearer" });
        const signInA = (await storeA.read(ENDPOINT))?.signInId;
        expect(z.uuidv7().safeParse(signInA).success).toBe(true);
        const revoked: { readonly accessToken: string | undefined; readonly clientId: string | undefined }[] = [];
        const heldA = createMcpOAuthProvider({
            server: "lims",
            url: ENDPOINT,
            store: storeA,
            signInId: signInA ?? null,
            revoke: async ({ provider }) => {
                revoked.push({
                    accessToken: (await provider.tokens())?.access_token,
                    clientId: (await provider.clientInformation())?.client_id,
                });
                return { status: "revoked" };
            },
        });
        expect((await heldA.clientInformation())?.client_id).toBe("client-a");

        await interactiveB.saveClientInformation?.({ client_id: "client-b" });
        await interactiveB.saveTokens({ access_token: "b-1", token_type: "Bearer" });
        const signInB = (await storeB.read(ENDPOINT))?.signInId;
        expect(signInB).not.toBe(signInA);

        await expect(heldA.tokens()).rejects.toMatchObject({ name: "SignInRequired" });
        await expect(heldA.clientInformation()).rejects.toMatchObject({ name: "SignInRequired" });
        await heldA.saveTokens({ access_token: "a-late", token_type: "Bearer" });
        expect(await storeB.read(ENDPOINT)).toMatchObject({ tokens: { access_token: "b-1" }, signInId: signInB });
        expect(revoked).toEqual([{ accessToken: "a-late", clientId: "client-a" }]);
    });

    test("serializes per-store token updates so a refresh racing sign-in does not interleave writes", async () => {
        const base = linuxStore();
        const events: string[] = [];
        let calls = 0;
        const racedStore: McpTokenStore = {
            read: (endpoint) => base.read(endpoint),
            update: (endpoint, change) =>
                base.update(endpoint, (current) => {
                    calls += 1;
                    events.push(`start:${calls}`);
                    const outcome = change(current);
                    events.push(`end:${calls}`);
                    return outcome;
                }),
        };
        const interactiveB = createMcpOAuthProvider({ server: "lims", url: ENDPOINT, store: racedStore, redirectUrl: "http://127.0.0.1:4100/callback" });
        await writeEntry(base, ENDPOINT, { tokens: { access_token: "a-1", token_type: "Bearer" }, signInId: "sign-in-a" });
        const heldA = createMcpOAuthProvider({
            server: "lims",
            url: ENDPOINT,
            store: racedStore,
            signInId: "sign-in-a",
            revoke: () => Promise.resolve({ status: "no_endpoint" }),
        });
        await Promise.all([
            heldA.saveTokens({ access_token: "a-refreshed", token_type: "Bearer" }),
            interactiveB.saveTokens({ access_token: "b-1", token_type: "Bearer" }),
        ]);
        expect(events).toEqual(["start:1", "end:1", "start:2", "end:2"]);
        const finalEntry = await base.read(ENDPOINT);
        expect(finalEntry?.tokens?.access_token).toBe("b-1");
        expect(finalEntry?.signInId).not.toBe("sign-in-a");

        const signInB = finalEntry?.signInId;
        const heldB = createMcpOAuthProvider({
            server: "lims",
            url: ENDPOINT,
            store: base,
            signInId: signInB ?? null,
            revoke: () => Promise.resolve({ status: "no_endpoint" }),
        });
        await Promise.all([takeMcpSignIn(base, ENDPOINT), heldB.saveTokens({ access_token: "b-late", token_type: "Bearer" })]);
        expect(await base.read(ENDPOINT)).toBeUndefined();
    });

    test("readMcpSignInId returns existing ids without locking and isolates a failed legacy backfill lock", async () => {
        const store = createMcpTokenStore({ platform: "linux", filePath, lockWaitMs: 100 });
        await writeEntry(store, "https://healthy.example/mcp", { tokens: { access_token: "ok-tok", token_type: "Bearer" }, signInId: "ok-id" });
        await writeEntry(store, "https://legacy.example/mcp", { tokens: { access_token: "legacy-tok", token_type: "Bearer" } });

        // Make lock acquisition fail for the real store; the healthy entry still resolves without the lock.
        mkdirSync(`${filePath}.lock`, { recursive: true });
        expect(await readMcpSignInId(store, "https://healthy.example/mcp")).toBe("ok-id");
        expect(await readMcpSignInId(store, "https://legacy.example/mcp")).toBeUndefined();
    });

    test("revokes newly rotated tokens when store.update throws", async () => {
        const revoked: string[] = [];
        const failing: McpTokenStore = {
            read: () => Promise.resolve({ tokens: { access_token: "a-1", token_type: "Bearer" }, signInId: "sign-in-a" }),
            update: () => Promise.reject(new Error("lock lost")),
        };
        const provider = createMcpOAuthProvider({
            server: "lims",
            url: ENDPOINT,
            store: failing,
            signInId: "sign-in-a",
            revoke: async ({ provider: p }) => {
                const token = (await p.tokens())?.access_token;
                if (token !== undefined) revoked.push(token);
                return { status: "revoked" };
            },
        });
        await expect(provider.saveTokens({ access_token: "a-rotated", token_type: "Bearer" })).rejects.toThrow("lock lost");
        expect(revoked).toEqual(["a-rotated"]);
    });
});
