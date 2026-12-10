import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { customizationFixture, writeAgentFile, writeSkill, type CustomizationFixture } from "../../../test_support/customization.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { createCustomizationService, PROMPT_FILE_LIMIT, SKILL_FILE_LIMIT } from "../../../modules/customization/service.ts";
import { customizationRoutes } from "../customization.ts";

// The routes alone, with no app and no bearer check: `app.test.ts` covers those. Each test has its own directories
// and its own config in memory.
let fixture: CustomizationFixture;
let routes: ReturnType<typeof customizationRoutes>;

beforeEach(() => {
    fixture = customizationFixture();
    routes = customizationRoutes(createCustomizationService(fixture.opts));
});

function send(method: string, path: string, body?: unknown): Promise<Response> {
    const init: RequestInit = body === undefined ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    return Promise.resolve(routes.request(path, init));
}

const agentListBody = z.object({ agents: z.array(z.looseObject({ id: z.string(), kind: z.string(), draft: z.boolean() })) });

describe("/catalog/agents", () => {
    test("GET lists the built-in agents and each draft", async () => {
        writeAgentFile(fixture, "broken", "---\nname: other\ndescription: Broken.\n---\nThe prompt.\n");

        const response = await send("GET", "/catalog/agents");

        expect(response.status).toBe(200);
        const { agents } = agentListBody.parse(await jsonBody(response));
        expect(agents.find((agent) => agent.id === "analyst")).toMatchObject({ kind: "builtin", draft: false });
        expect(agents.find((agent) => agent.id === "broken")).toMatchObject({ kind: "custom", draft: true });
    });

    test("GET of an unknown id is 404 `not_found`", async () => {
        const response = await send("GET", "/catalog/agents/nope");
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toMatchObject({ error: "not_found" });
    });

    test("PATCH with a prompt of a built-in agent is 403, and the reason says that the prompt is read-only", async () => {
        const response = await send("PATCH", "/catalog/agents/analyst", { prompt: "Do something else." });

        expect(response.status).toBe(403);
        expect((await errorBody(response)).message).toContain("is read-only");
        expect(fixture.config.agents).toBeUndefined();
    });

    test("PATCH attaches a skill, and turns off an agent that can be off", async () => {
        writeSkill(fixture.userSkillsDir, "lab-protocols");

        const attached = await send("PATCH", "/catalog/agents/analyst", { attach: { kind: "skill", name: "lab-protocols" } });
        expect(attached.status).toBe(200);
        expect(fixture.config.agents).toEqual({ analyst: { add: { skills: ["lab-protocols"] } } });

        const off = await send("PATCH", "/catalog/agents/drug-analyst", { enabled: false });
        expect(off.status).toBe(200);
        expect(await jsonBody(off)).toMatchObject({ id: "drug-analyst", enabled: false });
    });

    test("PATCH that turns off an agent that must stay on is 403 `forbidden`", async () => {
        const response = await send("PATCH", "/catalog/agents/analyst", { enabled: false });
        expect(response.status).toBe(403);
        expect(await errorBody(response)).toMatchObject({ error: "forbidden" });
    });

    test("POST clone is 201, and a second clone with the same id is 409 `conflict`", async () => {
        const first = await send("POST", "/catalog/agents/analyst/clone", { newId: "my-analyst" });
        expect(first.status).toBe(201);
        expect(await jsonBody(first)).toMatchObject({ id: "my-analyst", kind: "custom", path: join(fixture.agentsDir, "my-analyst.md") });

        const second = await send("POST", "/catalog/agents/analyst/clone", { newId: "my-analyst" });
        expect(second.status).toBe(409);
    });

    test("POST import of a file that does not exist is 400 `validation_error`", async () => {
        const response = await send("POST", "/catalog/agents/import", { path: join(fixture.root, "absent.md") });
        expect(response.status).toBe(400);
        expect(await errorBody(response)).toMatchObject({ error: "validation_error" });
    });

    test("GET found lists the agent files of other harnesses, and POST import takes the role that the body names", async () => {
        const dir = fixture.agentDirs[0]?.dir ?? "";
        mkdirSync(dir, { recursive: true });
        const source = join(dir, "lab-reporter.md");
        writeFileSync(source, "---\nname: lab-reporter\ndescription: Lab reports.\n---\nWrite the report.\n");

        expect(await jsonBody(send("GET", "/catalog/agents/found"))).toEqual({
            agents: [{ id: "lab-reporter", description: "Lab reports.", source: "Claude Code", path: source }],
            problems: [],
        });
        const refused = await send("POST", "/catalog/agents/import", { path: source, role: "wizard" });
        expect(refused.status).toBe(400);
        const error = await errorBody(refused);
        expect(error.error).toBe("validation_error");
        expect(error.message).toContain('No role "wizard"');
        const imported = await send("POST", "/catalog/agents/import", { path: source, role: "reporter" });
        expect(imported.status).toBe(201);
        expect(await imported.json()).toMatchObject({ id: "lab-reporter", role: "reporter" });
    });

    test("DELETE removes a custom agent, and refuses a built-in agent", async () => {
        writeAgentFile(fixture, "mine", "---\nname: mine\ndescription: Mine.\n---\nThe prompt.\n");

        expect(await jsonBody(send("DELETE", "/catalog/agents/mine"))).toEqual({ deleted: true });
        expect((await send("DELETE", "/catalog/agents/analyst")).status).toBe(403);
    });
});

describe("/skills", () => {
    test("GET lists the skills, GET with `dir` finds the skills of a directory, and POST import copies one", async () => {
        const source = writeSkill(join(fixture.root, "found"), "plate-reader");

        const listed = z.object({ skills: z.array(z.looseObject({ name: z.string() })) }).parse(await jsonBody(send("GET", "/skills")));
        expect(listed.skills.map((skill) => skill.name)).toEqual(["omics-general", "single-cell"]);

        const found = await jsonBody(send("GET", `/skills?dir=${encodeURIComponent(join(fixture.root, "found"))}`));
        expect(found).toMatchObject({ skills: [{ name: "plate-reader", kind: "found" }] });

        const imported = await send("POST", "/skills/import", { path: source });
        expect(imported.status).toBe(201);
        expect((await send("POST", "/skills/import", { path: source })).status).toBe(409);
    });
});

describe("/connectors and /credentials", () => {
    test("PATCH a connector, PUT a credential, and GET both lists", async () => {
        const patched = await send("PATCH", "/connectors/pubmed", { credentials: { ncbi: "ncbi-key" } });
        expect(patched.status).toBe(200);

        const put = await send("PUT", "/credentials/ncbi-key", { kind: "env", var: "INFLEXA_TEST_ROUTE_ABSENT_VAR" });
        expect(await jsonBody(put)).toEqual({ name: "ncbi-key", source: { kind: "env", var: "INFLEXA_TEST_ROUTE_ABSENT_VAR" }, resolves: false });

        expect(await jsonBody(send("GET", "/credentials"))).toEqual({
            credentials: [{ name: "ncbi-key", source: { kind: "env", var: "INFLEXA_TEST_ROUTE_ABSENT_VAR" }, resolves: false }],
        });
        const connectors = z.object({ connectors: z.array(z.looseObject({ id: z.string(), slots: z.array(z.looseObject({ credential: z.string() })) })) });
        const pubmed = connectors.parse(await jsonBody(send("GET", "/connectors"))).connectors.find((connector) => connector.id === "pubmed");
        expect(pubmed?.slots.map((slot) => slot.credential)).toEqual(["ncbi-key"]);
    });

    test("an unknown connector is 404, and a credential source with no kind is 400", async () => {
        expect((await send("PATCH", "/connectors/nope", {})).status).toBe(404);
        expect((await send("PUT", "/credentials/x", { var: "X" })).status).toBe(400);
    });
});

describe("/mcp", () => {
    test("POST adds a server, a bad name is 400 with the name rule, and a taken name is 409", async () => {
        const bad = await send("POST", "/mcp", { name: "lab.lims", entry: { type: "stdio", command: "lims-mcp" } });
        expect(bad.status).toBe(400);
        expect((await errorBody(bad)).message).toContain("lowercase letters, digits, and hyphens");

        const added = await send("POST", "/mcp", { name: "lims", entry: { type: "stdio", command: "lims-mcp" } });
        expect(added.status).toBe(201);
        expect((await send("POST", "/mcp", { name: "lims", entry: { type: "stdio", command: "lims-mcp" } })).status).toBe(409);
    });

    test("PATCH turns a server off, GET lists it, and DELETE removes it", async () => {
        await send("POST", "/mcp", { name: "lims", entry: { type: "stdio", command: "lims-mcp" } });

        expect(await jsonBody(send("PATCH", "/mcp/lims", { enabled: false }))).toMatchObject({ name: "lims", entry: { enabled: false } });
        expect(await jsonBody(send("GET", "/mcp"))).toMatchObject({ servers: [{ name: "lims" }] });
        expect(await jsonBody(send("DELETE", "/mcp/lims"))).toEqual({ deleted: true });
        expect((await send("DELETE", "/mcp/lims")).status).toBe(404);
    });

    test("auth and logout of a server with no OAuth are 400, and logout of an OAuth server deletes its tokens", async () => {
        await send("POST", "/mcp", { name: "lims", entry: { type: "stdio", command: "lims-mcp" } });
        await send("POST", "/mcp", { name: "remote", entry: { type: "http", url: "https://mcp.example/mcp", auth: "oauth" } });
        await fixture.tokenStore.write("https://mcp.example/mcp", { tokens: { access_token: "a", token_type: "Bearer" } });

        expect((await send("POST", "/mcp/lims/auth")).status).toBe(400);
        expect((await send("DELETE", "/mcp/lims/auth")).status).toBe(400);
        expect(await jsonBody(send("DELETE", "/mcp/remote/auth"))).toEqual({ signedIn: false, revocation: { status: "no_endpoint" } });
        expect(await fixture.tokenStore.read("https://mcp.example/mcp")).toBeUndefined();
    });
});

describe("POST /mcp/:name/auth", () => {
    const REMOTE = { type: "http", url: "https://mcp.example/mcp", auth: "oauth" };

    /** The `data:` frames of an SSE body. */
    async function frames(response: Response): Promise<unknown[]> {
        const text = await response.text();
        return text
            .split("\n\n")
            .filter((block) => block.startsWith("data: "))
            .map((block) => JSON.parseWith(block.slice("data: ".length), z.looseObject({ type: z.string() })));
    }

    test("the stream gives the authorization page and the callback first, then the outcome, and opens no browser", async () => {
        let callbackUrl = "";
        routes = customizationRoutes(
            createCustomizationService({
                ...fixture.opts,
                // The browser of the test comes back to the callback after the authorization page shows.
                signIn: async ({ provider, waitForCallback }) => {
                    callbackUrl = String(provider.redirectUrl);
                    await provider.redirectToAuthorization(new URL("https://auth.example/authorize"));
                    void fetch(`${callbackUrl}?code=the-code`);
                    await waitForCallback();
                    return { status: "authorized" };
                },
            }),
        );
        await send("POST", "/mcp", { name: "remote", entry: REMOTE });

        const response = await send("POST", "/mcp/remote/auth");

        expect(response.headers.get("Content-Type")).toBe("text/event-stream");
        expect(await frames(response)).toEqual([{ type: "authorize", url: "https://auth.example/authorize", callbackUrl }, { type: "signed_in" }]);
    });

    test("a sign-in that fails after the authorization page ends the stream with the error body", async () => {
        routes = customizationRoutes(
            createCustomizationService({
                ...fixture.opts,
                signIn: async ({ provider }) => {
                    await provider.redirectToAuthorization(new URL("https://auth.example/authorize"));
                    return { status: "failed", reason: "the person denied the access" };
                },
            }),
        );
        await send("POST", "/mcp", { name: "remote", entry: REMOTE });

        const sent = await frames(await send("POST", "/mcp/remote/auth"));

        expect(sent[1]).toMatchObject({ type: "failed", error: { error: "unavailable" } });
        expect(JSON.stringify(sent[1])).toContain("the person denied the access");
    });
});

describe("/catalog/roles, /skills/:name, stored credentials, and /mcp/found", () => {
    test("PUT a role makes a clone the active agent of the role, and the list gives the roles", async () => {
        expect((await send("POST", "/catalog/agents/planner/clone", { newId: "lab-planner" })).status).toBe(201);

        expect(await jsonBody(send("PUT", "/catalog/roles/planner", { agentId: "lab-planner" }))).toMatchObject({
            role: "planner",
            activeAgentId: "lab-planner",
        });
        const list = z
            .object({ roles: z.array(z.looseObject({ role: z.string(), activeAgentId: z.string().nullable() })) })
            .parse(await jsonBody(send("GET", "/catalog/agents")));
        expect(list.roles.find((role) => role.role === "planner")?.activeAgentId).toBe("lab-planner");
        expect((await send("PUT", "/catalog/roles/planner", { agentId: "analyst" })).status).toBe(400);
    });

    test("PATCH with a prompt rewrites a custom agent, and a built-in prompt stays read-only", async () => {
        await send("POST", "/catalog/agents/planner/clone", { newId: "lab-planner" });

        expect(await jsonBody(send("PATCH", "/catalog/agents/lab-planner", { prompt: "You plan." }))).toMatchObject({ prompt: "You plan." });
        expect((await send("PATCH", "/catalog/agents/planner", { prompt: "You plan." })).status).toBe(403);
    });

    test("PATCH with a description rewrites a custom agent, a built-in description stays read-only, and an empty one is 400", async () => {
        await send("POST", "/catalog/agents/analyst/clone", { newId: "lipid-analyst", description: "Lipids." });

        expect(await jsonBody(send("PATCH", "/catalog/agents/lipid-analyst", { description: "Lipidomics." }))).toMatchObject({ description: "Lipidomics." });
        expect((await send("PATCH", "/catalog/agents/analyst", { description: "Lipidomics." })).status).toBe(403);
        expect((await send("PATCH", "/catalog/agents/lipid-analyst", { description: "  " })).status).toBe(400);
    });

    test("GET a skill gives its text, and an unknown skill is 404", async () => {
        expect(await jsonBody(send("GET", "/skills/single-cell"))).toMatchObject({ name: "single-cell", kind: "builtin" });
        expect((await send("GET", "/skills/nope")).status).toBe(404);
    });

    test("PUT a stored credential answers with no value, and DELETE removes it", async () => {
        const body = await jsonBody(send("PUT", "/credentials/lims-key", { kind: "stored", value: "typed-secret" }));

        expect(body).toEqual({ name: "lims-key", source: { kind: "stored" }, resolves: true });
        expect(await jsonBody(send("DELETE", "/credentials/lims-key"))).toEqual({ deleted: true });
        expect((await send("DELETE", "/credentials/lims-key")).status).toBe(404);
    });

    test("GET /mcp/found lists the servers of other harnesses with no value", async () => {
        fixture.found = [
            {
                name: "lims",
                source: "Cursor",
                sourcePath: "/home/u/.cursor/mcp.json",
                entry: { type: "http", url: "https://lims.example/mcp", headers: { Authorization: "Bearer s" } },
            },
        ];

        const body = await jsonBody(send("GET", "/mcp/found"));

        expect(body).toEqual({
            candidates: [
                {
                    name: "lims",
                    source: "Cursor",
                    sourcePath: "/home/u/.cursor/mcp.json",
                    type: "http",
                    url: "https://lims.example/mcp",
                    envKeys: [],
                    headerKeys: ["Authorization"],
                },
            ],
        });
    });
});

describe("the file routes of agents and skills", () => {
    test("PUT /catalog/agents/:id/file makes a draft, GET gives its text, and a built-in agent is 403", async () => {
        const put = await send("PUT", "/catalog/agents/plate-runner/file", { content: "no frontmatter" });
        expect(put.status).toBe(200);
        expect(await jsonBody(put)).toMatchObject({ id: "plate-runner", draft: true });

        const read = await send("GET", "/catalog/agents/plate-runner/file");
        expect(await jsonBody(read)).toMatchObject({ id: "plate-runner", content: "no frontmatter" });

        const builtin = await send("GET", "/catalog/agents/analyst/file");
        expect(builtin.status).toBe(403);
        expect(await errorBody(builtin)).toMatchObject({ error: "forbidden" });
    });

    test("POST /catalog/agents/:id/export writes the file to an absolute path", async () => {
        writeAgentFile(fixture, "lipid-analyst", "---\nname: lipid-analyst\ndescription: Lipids.\n---\nThe prompt.\n");
        const target = join(fixture.root, "out", "lipid-analyst.md");

        const response = await send("POST", "/catalog/agents/lipid-analyst/export", { path: target });

        expect(response.status).toBe(201);
        expect(await jsonBody(response)).toEqual({ path: target });
    });

    test("PUT, GET, and DELETE /skills/:name/file act on one file, and DELETE /skills/:name removes the skill", async () => {
        writeSkill(fixture.userSkillsDir, "lab-protocols");

        const put = await send("PUT", "/skills/lab-protocols/file", { path: "references/pcr.md", content: "Run the PCR." });
        expect(put.status).toBe(200);
        const read = await send("GET", "/skills/lab-protocols/file?path=references%2Fpcr.md");
        expect(await jsonBody(read)).toEqual({ skill: "lab-protocols", path: "references/pcr.md", content: "Run the PCR." });
        const removedFile = await send("DELETE", "/skills/lab-protocols/file?path=references%2Fpcr.md");
        expect(await jsonBody(removedFile)).toEqual({ deleted: true });
        const keep = await send("DELETE", "/skills/lab-protocols/file?path=SKILL.md");
        expect(keep.status).toBe(400);

        const removed = await send("DELETE", "/skills/lab-protocols");
        expect(await jsonBody(removed)).toEqual({ deleted: true });
        expect((await send("GET", "/skills/lab-protocols")).status).toBe(404);
    });

    // JSON writes each control character as six bytes, thus each body below is above the default body limit.
    test("scenario: a file at the limit of the store — an agent file and an agent prompt of control characters at the limit are saved", async () => {
        const content = "\u0001".repeat(PROMPT_FILE_LIMIT);

        const file = await send("PUT", "/catalog/agents/plate-runner/file", { content });
        expect(file.status).toBe(200);
        expect(await jsonBody(await send("GET", "/catalog/agents/plate-runner/file"))).toMatchObject({ content });

        const path = writeAgentFile(fixture, "mine", "---\nname: mine\ndescription: Mine.\n---\nThe prompt.\n");
        // The edit writes the frontmatter, a blank line, the prompt, and a line end. The prompt fills the rest of the limit.
        const frame = "---\nname: mine\ndescription: Mine.\n---\n\n\n";
        const prompt = "\u0001".repeat(PROMPT_FILE_LIMIT - frame.length);
        const patch = await send("PATCH", "/catalog/agents/mine", { prompt });
        expect(patch.status).toBe(200);
        expect(Buffer.byteLength(readFileSync(path, "utf8"))).toBe(PROMPT_FILE_LIMIT);
    });

    test("scenario: an inline prompt that makes the agent file larger than its limit is 400, and the agent keeps its prompt", async () => {
        const path = writeAgentFile(fixture, "mine", "---\nname: mine\ndescription: Mine.\n---\nThe prompt.\n");

        // With the frontmatter, the file is above the limit, and the prompt alone is not.
        const response = await send("PATCH", "/catalog/agents/mine", { prompt: "x".repeat(PROMPT_FILE_LIMIT - 8) });

        expect(response.status).toBe(400);
        expect(await errorBody(response)).toEqual({
            error: "validation_error",
            message: `The file of the agent "mine" must be at most ${String(PROMPT_FILE_LIMIT)} bytes.`,
        });
        expect(readFileSync(path, "utf8")).toContain("The prompt.");
    });

    test("a PATCH with a refused field changes nothing — `enabled` with a prompt above the limit, or with an unknown skill, is 400, and the agent stays on", async () => {
        const original = "---\nname: mine\ndescription: Mine.\n---\nThe prompt.\n";
        const path = writeAgentFile(fixture, "mine", original);

        const prompt = await send("PATCH", "/catalog/agents/mine", { enabled: false, prompt: "x".repeat(PROMPT_FILE_LIMIT) });
        expect(prompt.status).toBe(400);
        expect(await errorBody(prompt)).toEqual({
            error: "validation_error",
            message: `The file of the agent "mine" must be at most ${String(PROMPT_FILE_LIMIT)} bytes.`,
        });
        const attach = await send("PATCH", "/catalog/agents/mine", { enabled: false, description: "Lipids.", attach: { kind: "skill", name: "no-such" } });
        expect(attach.status).toBe(400);
        expect(await errorBody(attach)).toEqual({ error: "validation_error", message: 'No skill "no-such".' });

        expect(fixture.config.agents).toBeUndefined();
        expect(await jsonBody(send("GET", "/catalog/agents/mine"))).toMatchObject({ id: "mine", enabled: true });
        expect(readFileSync(path, "utf8")).toBe(original);
    });

    test("a PATCH that attaches to a draft whose frontmatter does not parse is 400, and the draft and `enabled` do not change", async () => {
        const original = "---\nname: [mine\n---\nThe prompt.\n";
        const path = writeAgentFile(fixture, "mine", original);

        for (const body of [
            { enabled: false, attach: { kind: "connector", name: "pubmed" } },
            { prompt: "A new prompt.", attach: { kind: "connector", name: "pubmed" } },
            { enabled: false, detach: { kind: "connector", name: "pubmed" } },
        ]) {
            const response = await send("PATCH", "/catalog/agents/mine", body);
            expect(response.status).toBe(400);
            expect(await errorBody(response)).toEqual({
                error: "validation_error",
                message: `The frontmatter of ${path} does not parse. Correct the file in a text editor first.`,
            });
        }

        expect(fixture.config.agents).toBeUndefined();
        expect(readFileSync(path, "utf8")).toBe(original);
    });

    test("an edit of the description alone keeps an agent file above the limit", async () => {
        const prompt = "x".repeat(PROMPT_FILE_LIMIT);
        const path = writeAgentFile(fixture, "mine", `---\nname: mine\ndescription: Mine.\n---\n\n${prompt}\n`);

        const response = await send("PATCH", "/catalog/agents/mine", { description: "Lipids." });

        expect(response.status).toBe(200);
        expect(readFileSync(path, "utf8")).toContain("description: Lipids.");
        expect(readFileSync(path, "utf8")).toContain(prompt);
    });

    test("scenario: a file at the limit of the store — a skill file of control characters at the limit is saved", async () => {
        writeSkill(fixture.userSkillsDir, "lab-protocols");
        const content = "\u0001".repeat(SKILL_FILE_LIMIT);

        const put = await send("PUT", "/skills/lab-protocols/file", { path: "references/raw.txt", content });

        expect(put.status).toBe(200);
        const read = await send("GET", "/skills/lab-protocols/file?path=references%2Fraw.txt");
        expect(await jsonBody(read)).toEqual({ skill: "lab-protocols", path: "references/raw.txt", content });
    });

    test("a write to a built-in skill is 403, and a path that leaves the skill is 400", async () => {
        const builtin = await send("PUT", "/skills/single-cell/file", { path: "notes.md", content: "x" });
        expect(builtin.status).toBe(403);

        writeSkill(fixture.userSkillsDir, "lab-protocols");
        const escape = await send("GET", "/skills/lab-protocols/file?path=..%2Fx.md");
        expect(escape.status).toBe(400);
        expect(await errorBody(escape)).toMatchObject({ error: "validation_error" });
    });
});
