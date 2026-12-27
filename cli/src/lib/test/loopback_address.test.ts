import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { launchWithBinary } from "../../modules/embedding/local-provider.ts";
import { postgresHostOf } from "../config.ts";
import { awaitOk } from "../../test_support/result.ts";
import { runStackChild, srcPath } from "../../test_support/stack_child.ts";
import { serverBaseUrl } from "../../client/api.ts";

type Heard = { readonly own: string[]; readonly other: string[] };

const closers: (() => void)[] = [];
afterEach(() => {
    for (const close of closers.splice(0)) close();
});

function listen(host: string, port: number, onClient: () => void): Promise<Server> {
    const { promise, resolve, reject } = Promise.withResolvers<Server>();
    const server = createServer((socket) => {
        onClient();
        socket.on("error", () => undefined);
        socket.end("HTTP/1.1 500 no\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    });
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
    return promise;
}

/** One port with two listeners: `own` on `127.0.0.1`, and `other` on `::1`. */
async function sharedPort(name: string, heard: Heard): Promise<number> {
    const own = await listen("127.0.0.1", 0, () => heard.own.push(name));
    closers.push(() => own.close());
    const address = own.address();
    if (address === null || typeof address === "string") throw new Error("the listener has no port");
    const other = await listen("::1", address.port, () => heard.other.push(name));
    closers.push(() => other.close());
    return address.port;
}

describe("the address of each local service", () => {
    test.each([
        ["no host in the config", undefined],
        ["`localhost` in the config", "localhost"],
        ["an empty host in the config", ""],
    ])(
        "the proxy and the database are reached on 127.0.0.1 only, with %s",
        async (_name, host) => {
            const heard: Heard = { own: [], other: [] };
            const [proxy, database] = [await sharedPort("proxy", heard), await sharedPort("database", heard)];
            const run = await runStackChild(
                `
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const { listModelCandidates } = await import(${JSON.stringify(srcPath("modules/proxy/models.ts"))});
            const { resolvePostgresAddress } = await import(${JSON.stringify(srcPath("lib/config.ts"))});
            const { createPool } = await import(${JSON.stringify(import.meta.resolve("@inflexa-ai/harness"))});
            await listModelCandidates("key");
            const { port, ...conn } = resolvePostgresAddress();
            await createPool({ ...conn, password: "test-password", port: String(port), sslMode: "disable" }).query("select 1").catch(() => undefined);
            process.exit(0);
            `,
                {
                    // The Postgres client reads `PGHOST` when it gets no host.
                    vars: { PGHOST: "::1", INFLEXA_CLIPROXY_PORT: String(proxy), INFLEXA_POSTGRES_PORT: String(database) },
                    configText: JSON.stringify({ telemetry: false, postgres: host === undefined ? undefined : { host } }),
                },
            );
            expect(run).toMatchObject({ exitCode: 0, stderr: "" });
            expect(heard).toEqual({ own: ["proxy", "database"], other: [] });
            // A cold start of the child compiles the CLI and the harness.
        },
        30_000,
    );

    test("each spelling of this machine as the Postgres host gives 127.0.0.1, and any other host stays", () => {
        const spellings = ["LocalHost", " localhost ", "localhost.", "db.localhost", "::1", "[::1]", "127.0.0.1", "  "];
        expect(spellings.map(postgresHostOf)).toEqual(spellings.map(() => "127.0.0.1"));
        expect(["db.internal", "10.0.0.5", "localhost.example.com"].map(postgresHostOf)).toEqual(["db.internal", "10.0.0.5", "localhost.example.com"]);
    });

    test("no command sends a request for 127.0.0.1 to the HTTP proxy of the person", async () => {
        const run = await runStackChild(
            `
            process.on("exit", () => console.log("\\n" + process.env.NO_PROXY));
            process.argv = [process.execPath, "inflexa", "--version"];
            await import(${JSON.stringify(srcPath("index.ts"))});
            `,
            { vars: { HTTP_PROXY: "http://192.0.2.1:1", NO_PROXY: "corp.example" } },
        );
        expect(run.exitCode).toBe(0);
        expect(run.stdout.trim().split("\n").at(-1)?.split(",")).toEqual(["corp.example", "127.0.0.1", "localhost"]);
    }, 30_000);

    test("the local embedding server is reached on 127.0.0.1 only", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inflexa-embedding-"));
        closers.push(() => rmSync(dir, { recursive: true, force: true }));
        const binary = join(dir, "llama-server");
        // The stand-in opens both listeners, because the launcher picks the port.
        writeFileSync(
            binary,
            `#!${process.execPath}
            const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
            const host = process.argv[process.argv.indexOf("--host") + 1];
            const heard = [];
            Bun.serve({ hostname: "::1", port, fetch: (r) => { heard.push(new URL(r.url).pathname); return Response.json({}); } });
            Bun.serve({ hostname: host, port, fetch: () => Response.json({ heard }) });`,
        );
        chmodSync(binary, 0o755);
        const handle = await awaitOk(launchWithBinary(binary, "/model.gguf", 5_000, 25));
        closers.push(() => void handle.stop());
        expect(await (await fetch(`${handle.baseURL}/embeddings`, { method: "POST", body: "a text" })).json()).toEqual({ heard: [] });
    });

    test("the local server and its browser link name 127.0.0.1", () => {
        expect(serverBaseUrl(1)).toBe("http://127.0.0.1:1");
    });
});
