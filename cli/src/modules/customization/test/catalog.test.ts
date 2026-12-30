import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executorsOf, resolveCatalog, type AgentEntry, type McpOAuthProvider } from "@inflexa-ai/harness";

import type { Config } from "../../../lib/config.ts";
import { DEFAULT_THEME_ID } from "../../../lib/design_system.ts";
import { createFileCatalog, isValidMcpServerName, type FileCatalog } from "../catalog.ts";
import type { CredentialReader } from "../credentials.ts";
import { createMcpOAuthProvider, createMcpTokenStore } from "../mcp_tokens.ts";

let root = "";
let builtinSkillsDir = "";
let userSkillsDir = "";
let agentsDir = "";

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "inflexa-file-catalog-"));
    builtinSkillsDir = join(root, "builtin-skills");
    userSkillsDir = join(root, "user-skills");
    agentsDir = join(root, "agents");
    mkdirSync(agentsDir, { recursive: true });
});
afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

/** The config of a new install with the given customization blocks. */
function config(blocks: Partial<Config> = {}): Config {
    return { telemetry: false, theme: DEFAULT_THEME_ID, leaderTimeout: 2000, embedding: { mode: "off" }, ...blocks };
}

function writeSkill(skillsRoot: string, name: string, description: string): void {
    mkdirSync(join(skillsRoot, name), { recursive: true });
    writeFileSync(join(skillsRoot, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nThe body.\n`);
}

function writeAgent(id: string, frontmatter: readonly string[], prompt = "Analyze the lipids."): void {
    writeFileSync(join(agentsDir, `${id}.md`), `---\nname: ${id}\n${frontmatter.join("\n")}\n---\n\n${prompt}\n`);
}

const credentials: CredentialReader = { read: (name) => Promise.resolve(name === "github" ? "gh-token" : undefined) };

function catalogOver(current: () => Config, mcpAuth?: (server: string, url: string) => McpOAuthProvider): FileCatalog {
    return createFileCatalog({ builtinSkillsDir, userSkillsDir, agentsDir, credentials, mcpAuth, readConfig: current });
}

/** The custom entries of a catalog: the built-in entries hold the local additions of the CLI as well. */
async function customEntries(catalog: FileCatalog): Promise<AgentEntry[]> {
    return (await catalog.agents()).filter((entry) => entry.kind === "custom");
}

describe("createFileCatalog — agents", () => {
    test("a change of a built-in agent becomes a builtin entry, and a key that is no built-in id is left out", async () => {
        const catalog = catalogOver(() =>
            config({
                agents: {
                    analyst: { add: { skills: ["lab-protocols"] }, remove: { connectors: ["chembl"] } },
                    planner: { enabled: false },
                    nobody: { enabled: false },
                },
            }),
        );

        expect(await catalog.agents()).toEqual([
            { kind: "builtin", id: "analyst", enabled: true, add: { skills: ["lab-protocols"] }, remove: { connectors: ["chembl"] } },
            { kind: "builtin", id: "planner", enabled: false, add: {}, remove: {} },
        ]);
    });

    test("a valid agent file becomes a custom entry, and a draft is left out", async () => {
        writeAgent("lipid-analyst", ["description: Analyzes lipid panels.", "connectors: [pubmed]"]);
        writeAgent("lims-analyst", ["description: d", "mcpServers: [lipidmaps]"]);
        const catalog = catalogOver(() => config());

        expect(await customEntries(catalog)).toEqual([
            {
                kind: "custom",
                enabled: true,
                definition: {
                    id: "lipid-analyst",
                    name: "lipid-analyst",
                    role: "executor",
                    description: "Analyzes lipid panels.",
                    prompt: "Analyze the lipids.",
                    connectors: ["pubmed"],
                    mcp: [],
                    skills: [],
                },
            },
        ]);
        expect((await catalog.agentFiles()).find((file) => file.id === "lims-analyst")).toMatchObject({
            status: "draft",
            gaps: [{ type: "unknown_mcp_server", name: "lipidmaps" }],
        });
    });

    test("`agents.<custom>.enabled: false` turns a custom agent off", async () => {
        writeAgent("lipid-analyst", ["description: d"]);
        const catalog = catalogOver(() => config({ agents: { "lipid-analyst": { enabled: false } } }));

        expect(await customEntries(catalog)).toMatchObject([{ kind: "custom", enabled: false, definition: { id: "lipid-analyst" } }]);
    });

    test("an agent file added after a first resolve is an executor of the next resolve, which the planner lists", async () => {
        const catalog = catalogOver(() => config());
        const before = executorsOf(await resolveCatalog(catalog)).map((agent) => agent.id);
        expect(before).not.toContain("lipid-analyst");

        writeAgent("lipid-analyst", ["description: Analyzes lipidomics data."]);

        const after = executorsOf(await resolveCatalog(catalog)).map((agent) => agent.id);
        expect(after).toEqual([...before, "lipid-analyst"]);
    });

    test("an edit of an agent file applies at the next read", async () => {
        writeAgent("lipid-analyst", ["description: d"], "The first prompt.");
        const catalog = catalogOver(() => config());
        expect(await customEntries(catalog)).toMatchObject([{ definition: { prompt: "The first prompt." } }]);

        writeAgent("lipid-analyst", ["description: d"], "The second prompt.");

        expect(await customEntries(catalog)).toMatchObject([{ definition: { prompt: "The second prompt." } }]);
    });

    test("an agent file resolves a server, a skill, and a connector that the catalog knows", async () => {
        writeSkill(userSkillsDir, "lab-protocols", "Protocols of the lab.");
        writeAgent("lims-analyst", ["description: d", "connectors: [pubmed]", "mcpServers: [lims]", "skills: [lab-protocols]"]);
        const catalog = catalogOver(() => config({ mcp: { lims: { type: "stdio", command: "lims-mcp" } } }));

        expect(await customEntries(catalog)).toMatchObject([{ kind: "custom", definition: { id: "lims-analyst", mcp: ["lims"], skills: ["lab-protocols"] } }]);
    });
});

describe("createFileCatalog — skills", () => {
    test("a custom skill is listed beside the built-in skills, and a custom skill with a built-in name is left out", async () => {
        writeSkill(builtinSkillsDir, "single-cell", "The built-in single-cell skill.");
        writeSkill(userSkillsDir, "single-cell", "A custom copy.");
        writeSkill(userSkillsDir, "lab-protocols", "Protocols of the lab.");
        const catalog = catalogOver(() => config());

        const skills = await catalog.skills.list();

        expect([...skills].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
            { name: "lab-protocols", description: "Protocols of the lab." },
            { name: "single-cell", description: "The built-in single-cell skill." },
        ]);
    });
});

describe("createFileCatalog — MCP servers", () => {
    test("a credential reference in `env` and in `headers` resolves to the value of the credential", async () => {
        const catalog = catalogOver(() =>
            config({
                mcp: {
                    github: { type: "http", url: "https://gh.example/mcp", headers: { Authorization: "Bearer ${cred:github}" } },
                    lims: { type: "stdio", command: "lims-mcp", args: ["--ro"], env: { LIMS_TOKEN: "${cred:github}", LIMS_MODE: "read" } },
                },
            }),
        );

        const servers = await catalog.mcpServers();
        const secondServers = await catalog.mcpServers();
        const github = servers.find((server) => server.name === "github");
        const secondGithub = secondServers.find((server) => server.name === "github");
        const lims = servers.find((server) => server.name === "lims");
        expect(github?.transport.kind).toBe("http");
        expect(github?.transport.kind === "http" ? await github.transport.readHeaders?.() : undefined).toEqual({ Authorization: "Bearer gh-token" });
        expect(
            github?.transport.kind === "http" && secondGithub?.transport.kind === "http"
                ? github.transport.readHeaders === secondGithub.transport.readHeaders
                : false,
        ).toBe(true);
        expect(lims).toEqual({
            name: "lims",
            transport: { kind: "stdio", command: "lims-mcp", args: ["--ro"], env: { LIMS_TOKEN: "gh-token", LIMS_MODE: "read" } },
            approval: "never",
            scriptable: false,
        });
    });

    test("an HTTP header server reads updated credentials, rejects missing ones, and stops when disabled", async () => {
        let token: string | undefined = "first-token";
        let current = config({
            mcp: { github: { type: "http", url: "https://gh.example/mcp", headers: { Authorization: "Bearer ${cred:github}" } } },
        });
        const reader: CredentialReader = { read: (name) => Promise.resolve(name === "github" ? token : undefined) };
        const catalog = createFileCatalog({ builtinSkillsDir, userSkillsDir, agentsDir, credentials: reader, readConfig: () => current });

        const [server] = await catalog.mcpServers();
        if (server?.transport.kind !== "http" || server.transport.readHeaders === undefined) {
            throw new Error("expected an HTTP server with readHeaders");
        }
        expect(await server.transport.readHeaders()).toEqual({ Authorization: "Bearer first-token" });

        token = "second-token";
        expect(await server.transport.readHeaders()).toEqual({ Authorization: "Bearer second-token" });

        token = undefined;
        await expect(server.transport.readHeaders()).rejects.toThrow();

        token = "third-token";
        current = config({ mcp: { github: { type: "http", url: "https://gh.example/mcp", enabled: false } } });
        await expect(server.transport.readHeaders()).rejects.toThrow();
    });

    test("an `oauth` entry with no mcpAuth still reads its headers", async () => {
        const catalog = catalogOver(() =>
            config({
                mcp: { lims: { type: "http", url: "https://lims.example/mcp", auth: "oauth", headers: { "X-Api-Key": "${cred:github}" } } },
            }),
        );
        const [server] = await catalog.mcpServers();
        expect(server?.transport.kind === "http" ? await server.transport.readHeaders?.() : undefined).toEqual({ "X-Api-Key": "gh-token" });
    });

    test("a disabled entry, an entry with an invalid name, and an entry that does not parse are left out", async () => {
        const catalog = catalogOver(() =>
            config({
                mcp: {
                    "lab.lims": { type: "stdio", command: "lims-mcp" },
                    off: { type: "stdio", command: "off-mcp", enabled: false },
                    broken: { type: "sse", url: "https://x.example" },
                    lims: { type: "stdio", command: "lims-mcp" },
                },
            }),
        );

        expect((await catalog.mcpServers()).map((server) => server.name)).toEqual(["lims"]);
        expect(catalog.mcpRecords().map((record) => [record.name, "problem" in record])).toEqual([
            ["lab.lims", true],
            ["off", false],
            ["broken", true],
            ["lims", false],
        ]);
    });

    test("an `oauth` entry gets the provider of its name, URL, and sign-in, and keeps live readHeaders", async () => {
        const signIns: [string, string][] = [];
        let signInId = "sign-in-1";
        let apiKey = "k1";
        const providers: McpOAuthProvider[] = [];
        const makeProvider = () =>
            createMcpOAuthProvider({
                server: "lims",
                url: "https://lims.example/mcp",
                store: createMcpTokenStore({ platform: "linux", filePath: join(root, `mcp-tokens-${providers.length}.json`) }),
            });
        const reader: CredentialReader = { read: (name) => Promise.resolve(name === "lims" ? apiKey : undefined) };
        const catalog = createFileCatalog({
            builtinSkillsDir,
            userSkillsDir,
            agentsDir,
            credentials: reader,
            mcpAuth: (server, url) => {
                signIns.push([server, url]);
                const created = makeProvider();
                providers.push(created);
                return created;
            },
            mcpSignInId: () => Promise.resolve(signInId),
            readConfig: () =>
                config({ mcp: { lims: { type: "http", url: "https://lims.example/mcp", auth: "oauth", headers: { "X-Api-Key": "${cred:lims}" } } } }),
        });

        const [first] = await catalog.mcpServers();
        const [second] = await catalog.mcpServers();
        expect(signIns).toEqual([["lims", "https://lims.example/mcp"]]);
        expect(first?.transport).toMatchObject({ kind: "http", auth: providers[0] });
        expect(second?.transport.kind === "http" ? second.transport.auth : undefined).toBe(providers[0]);
        expect(first?.transport.kind === "http" ? await first.transport.readHeaders?.() : undefined).toEqual({ "X-Api-Key": "k1" });
        apiKey = "k2";
        expect(second?.transport.kind === "http" ? await second.transport.readHeaders?.() : undefined).toEqual({ "X-Api-Key": "k2" });

        signInId = "sign-in-2";
        const [third] = await catalog.mcpServers();
        expect(signIns).toHaveLength(2);
        expect(third?.transport.kind === "http" ? third.transport.auth : undefined).toBe(providers[1]);
        expect(providers[1]).not.toBe(providers[0]);
    });
});

describe("isValidMcpServerName", () => {
    test.each(["lims", "lims-2", "0lims", "a".repeat(32)])("%s is valid", (name) => {
        expect(isValidMcpServerName(name)).toBe(true);
    });

    test.each(["", "lab.lims", "-lims", "Lims", "lims_query", "a".repeat(33)])("%s is not valid", (name) => {
        expect(isValidMcpServerName(name)).toBe(false);
    });
});
