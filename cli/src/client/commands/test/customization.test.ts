import { describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { PassThrough } from "node:stream";

import { errAsync, ok, okAsync } from "neverthrow";

import * as cliModule from "../../../lib/cli.ts";
import { captureConsole } from "../../../test_support/console_capture.ts";
import { fakeClient } from "../../../test_support/fake_client.ts";
import { replaceProperty } from "../../../test_support/replace_property.ts";
import { agentAttach, agentSet, agentShow, MCP_REPEAT_WARNING, mcpAdd, mcpAuth, mcpInstall, mcpLs, mcpSearch, type McpAuthOpts } from "../customization.ts";

const LIMS = {
    type: "stdio",
    command: "lims-mcp",
    args: ["--port", "1"],
    env: { TOKEN: "${cred:lims}" },
    approval: "always",
    scriptable: false,
    enabled: true,
};

describe("inflexa mcp add", () => {
    test("sends a local server entry, and prints the warning about repeated calls before the confirmation", async () => {
        const client = fakeClient(() => ({ status: 201, body: { name: "lims", entry: LIMS } }));

        const out = await captureConsole(() => mcpAdd("lims", ["lims-mcp", "--port", "1"], { env: ["TOKEN=${cred:lims}"] }, client.opts));

        expect(client.requests).toEqual([
            {
                method: "POST",
                path: "/api/v1/mcp",
                body: {
                    name: "lims",
                    entry: { type: "stdio", command: "lims-mcp", args: ["--port", "1"], env: { TOKEN: "${cred:lims}" }, scriptable: false, enabled: true },
                },
            },
        ]);
        const warning = out.stdout.indexOf(MCP_REPEAT_WARNING);
        expect(warning).toBeGreaterThanOrEqual(0);
        expect(out.stdout.indexOf('Added the MCP server "lims".')).toBeGreaterThan(warning);
        expect(MCP_REPEAT_WARNING).toContain("act two times");
    });

    test("sends an HTTP server entry with its headers and OAuth", async () => {
        const client = fakeClient(() => ({
            status: 201,
            body: {
                name: "remote",
                entry: { type: "http", url: "https://mcp.example", headers: {}, auth: "oauth", approval: "always", scriptable: false, enabled: true },
            },
        }));

        const out = await captureConsole(() => mcpAdd("remote", [], { url: "https://mcp.example", header: ["X-Team=a=b"], oauth: true }, client.opts));

        expect(client.requests[0]?.body).toEqual({
            name: "remote",
            entry: { type: "http", url: "https://mcp.example", headers: { "X-Team": "a=b" }, auth: "oauth", scriptable: false, enabled: true },
        });
        expect(out.stdout).toContain("inflexa mcp auth remote");
    });
});

describe("inflexa agent set", () => {
    const LAB_PLANNER = {
        id: "lab-planner",
        kind: "custom",
        draft: false,
        role: "planner",
        enabled: true,
        active: false,
        description: "Plans.",
        path: "/agents/lab-planner.md",
        attachments: { connectors: [], mcp: [], skills: [] },
        gaps: [],
        prompt: "You plan.",
        digest: "0f3a",
    };

    test("scenario: the digest that `agent show` prints goes with the change, and the answer prints the next one", async () => {
        const client = fakeClient((request) => ({ status: 200, body: request.method === "GET" ? LAB_PLANNER : { ...LAB_PLANNER, digest: "9b1c" } }));

        const shown = await captureConsole(() => agentShow("lab-planner", {}, client.opts));
        const out = await captureConsole(() => agentSet("lab-planner", { prompt: "You plan well.", baseDigest: "0f3a" }, client.opts));

        expect(shown.stdout).toContain("digest: 0f3a");
        expect(client.requests.map((request) => request.method)).toEqual(["GET", "PATCH"]);
        expect(client.requests.at(-1)?.body).toEqual({ prompt: "You plan well.", baseDigest: "0f3a" });
        expect(out.stdout).toContain("9b1c");
    });

    test("scenario: with no digest the command changes the agent as it is now", async () => {
        const client = fakeClient(() => ({ status: 200, body: LAB_PLANNER }));

        await captureConsole(() => agentSet("lab-planner", { description: "Plans the assays." }, client.opts));

        expect(client.requests.map((request) => [request.method, request.body])).toEqual([
            ["GET", undefined],
            ["PATCH", { description: "Plans the assays.", baseDigest: "0f3a" }],
        ]);
    });
});

describe("inflexa agent detach", () => {
    test("sends one change for each name, and prints the gaps one time, after the last name", async () => {
        const client = fakeClient(() => ({
            status: 200,
            body: { id: "analyst", gaps: [{ reason: "unknown_skill", reference: "x", message: "No skill x." }] },
        }));

        const out = await captureConsole(() => agentAttach("analyst", "skill", ["single-cell", "proteomics"], false, client.opts));

        expect(client.requests.map((request) => request.body)).toEqual([
            { detach: { kind: "skill", name: "single-cell" } },
            { detach: { kind: "skill", name: "proteomics" } },
        ]);
        expect(out.stdout).toContain('Detached the skill "single-cell" from "analyst".');
        expect(out.stdout).toContain('Detached the skill "proteomics" from "analyst".');
        expect(out.stdout.split("No skill x.").length - 1).toBe(1);
    });
});

describe("inflexa mcp install, search, and ls", () => {
    const label = "npx -y --registry http://127.0.0.1:1 @lab/notes@1.0.0";
    const page = {
        servers: [
            {
                name: "io.github.lab/notes",
                description: "Notes.\u001b[2K",
                version: "1.0.0",
                installs: [{ id: 0, kind: "npm", label: `${label}\u001b`, inputs: [] }],
            },
        ],
    };

    test("install prints the full command before the server is added", async () => {
        const client = fakeClient((req) => (req.method === "GET" ? { status: 200, body: page } : { status: 201, body: { name: "notes", entry: LIMS } }));

        const out = await captureConsole(() => mcpInstall("io.github.lab/notes", { command: label }, client.opts));

        const command = out.stdout.indexOf(`This server runs on this computer: ${label}\n`);
        expect(command).toBeGreaterThanOrEqual(0);
        expect(out.stdout.indexOf('Added the MCP server "notes"')).toBeGreaterThan(command);
        expect(client.requests.at(-1)).toMatchObject({ method: "POST", path: "/api/v1/mcp/install", body: { command: label } });
    });

    test("with no terminal, install needs the command that the approval showed", async () => {
        replaceProperty(process.stdin, "isTTY", false);
        const client = fakeClient(() => ({ status: 200, body: page }));
        const exit = spyOn(cliModule, "fail").mockImplementation((message: string): never => {
            throw new Error(message);
        });
        onTestFinished(() => exit.mockRestore());

        await expect(captureConsole(() => mcpInstall("io.github.lab/notes", {}, client.opts))).rejects.toThrow("Give --command");
        expect(client.requests.map((req) => req.method)).toEqual(["GET"]);
    });

    test("search prints no control character of the registry", async () => {
        const client = fakeClient(() => ({ status: 200, body: page }));

        const out = await captureConsole(() => mcpSearch("notes", {}, client.opts));

        expect(out.stdout).toContain(label);
        expect(out.stdout).not.toContain("\u001b");
    });

    test("install prompts for secret registry inputs through promptSecret", async () => {
        replaceProperty(process.stdin, "isTTY", true);
        const secretPage = {
            nextCursor: null,
            servers: [
                {
                    name: "io.github.lab/notes",
                    description: "Notes.",
                    version: "1.0.0",
                    installs: [
                        {
                            id: 0,
                            kind: "npm",
                            label,
                            inputs: [{ name: "API_KEY", description: "token", required: true, secret: true }],
                        },
                    ],
                },
            ],
        };
        const confirmSpy = spyOn(cliModule, "confirm").mockResolvedValue(true);
        const prompts: string[] = [];
        const secretSpy = spyOn(cliModule, "promptSecret").mockImplementation((message) => {
            prompts.push(message);
            return Promise.resolve("val");
        });
        onTestFinished(() => {
            confirmSpy.mockRestore();
            secretSpy.mockRestore();
        });
        const client = fakeClient((req) => (req.method === "GET" ? { status: 200, body: secretPage } : { status: 201, body: { name: "notes", entry: LIMS } }));

        await captureConsole(() => mcpInstall("io.github.lab/notes", {}, client.opts));

        expect(prompts).toEqual(["API_KEY (token)"]);
    });

    test("ls names a server that runs with an option that the registry can no longer set", async () => {
        const entry = { ...LIMS, command: "npx", args: ["-y", "--registry=http://127.0.0.1:1", "@lab/notes"], env: {} };
        const client = fakeClient(() => ({ status: 200, body: { servers: [{ name: "notes", entry }] } }));

        const out = await captureConsole(() => mcpLs({}, client.opts));

        expect(out.stdout).toContain('! The MCP server "notes" runs with "--registry=http://127.0.0.1:1"');
        expect(out.stdout).toContain("`inflexa mcp rm notes`");
    });
});

describe("inflexa mcp auth", () => {
    test("prints the authorization URL and the port-forward over SSH, and sends a pasted callback to the callback port", async () => {
        const encoder = new TextEncoder();
        const pasted: string[] = [];
        let pastedOne: () => void = () => undefined;
        const delivered = new Promise<void>((resolvePromise) => {
            pastedOne = resolvePromise;
        });
        // The server of the test: the authorization frame, then the outcome once the paste reached the callback.
        const body = new ReadableStream<Uint8Array>({
            async start(controller) {
                controller.enqueue(encoder.encode(": open\n\n"));
                const authorize = { type: "authorize", url: "https://auth.example/authorize?client_id=c", callbackUrl: "http://127.0.0.1:43123/callback" };
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(authorize)}\n\n`));
                await delivered;
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "signed_in" })}\n\n`));
                controller.close();
            },
        });
        const input = new PassThrough();
        const lines: string[] = [];
        const opened: string[] = [];
        const opts: McpAuthOpts = {
            discover: () => okAsync({ baseUrl: "http://server.test", token: "t" }),
            fetch: () => Promise.resolve(new Response(body, { headers: { "Content-Type": "text/event-stream" } })),
            write: (line) => {
                lines.push(line);
                if (line.startsWith("If the browser cannot reach")) input.write("http://localhost:43123/callback?code=the-code\n");
            },
            open: (url) => {
                opened.push(url);
                return okAsync(undefined);
            },
            sshConnection: "10.0.0.5 51000 10.0.0.9 22",
            input,
            deliver: (url) => {
                pasted.push(url.toString());
                pastedOne();
                return Promise.resolve(ok(undefined));
            },
        };

        await mcpAuth("remote", opts);

        expect(opened).toEqual(["https://auth.example/authorize?client_id=c"]);
        expect(lines[0]).toContain("https://auth.example/authorize?client_id=c");
        expect(lines.join("\n")).toContain("ssh -N -L 43123:127.0.0.1:43123 ");
        expect(lines.join("\n")).toContain("If the browser cannot reach http://127.0.0.1:43123/ after the sign-in");
        expect(pasted).toEqual(["http://127.0.0.1:43123/callback?code=the-code"]);
        expect(lines.at(-1)).toBe('Signed in to "remote".');
    });

    test("a browser that does not open gets a line that names the browser setting", async () => {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                const authorize = { type: "authorize", url: "https://auth.example/authorize", callbackUrl: "http://127.0.0.1:43123/callback" };
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(authorize)}\n\n`));
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "signed_in" })}\n\n`));
                controller.close();
            },
        });
        const lines: string[] = [];
        const opts: McpAuthOpts = {
            discover: () => okAsync({ baseUrl: "http://server.test", token: "t" }),
            fetch: () => Promise.resolve(new Response(body, { headers: { "Content-Type": "text/event-stream" } })),
            write: (line) => lines.push(line),
            open: () => errAsync({ type: "no_display", reason: "disabled" }),
            sshConnection: null,
            input: null,
            deliver: () => Promise.resolve(ok(undefined)),
        };

        await mcpAuth("remote", opts);

        expect(lines.join("\n")).toContain("INFLEXA_BROWSER");
        expect(lines.join("\n")).not.toContain("Opened");
    });
});
