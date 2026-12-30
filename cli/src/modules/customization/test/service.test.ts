import { MAX_ITEM_FILES, splitFrontmatter } from "@inflexa-ai/harness";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { BUILTIN_AGENTS, revokeMcpSignIn, type McpAuthorizationCallback } from "@inflexa-ai/harness";
import { startMcpOAuthFixture } from "@inflexa-ai/harness/testing";
import { beforeEach, describe, expect, test } from "bun:test";

import type { McpAuthorization, McpEntryView } from "../../../api/customization.ts";
import { messageOf } from "../../../lib/cause.ts";
import { clearEnvVars } from "../../../test_support/env_vars.ts";
import { sha256Of } from "../../../lib/hash.ts";
import { customizationFixture, writeAgentFile, writeSkill, type CustomizationFixture } from "../../../test_support/customization.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { createMcpOAuthProvider, readMcpSignInId } from "../mcp_tokens.ts";
import { createCustomizationService, PROMPT_FILE_LIMIT, type CustomizationError, type CustomizationService } from "../service.ts";

let fixture: CustomizationFixture;
let service: CustomizationService;

beforeEach(() => {
    fixture = customizationFixture();
    service = createCustomizationService(fixture.opts);
});

const LIMS: McpEntryView = { type: "stdio", command: "lims-mcp", args: [], env: {}, approval: "never", scriptable: false, enabled: true };

function frontmatterOf(path: string): unknown {
    const split = splitFrontmatter(readFileSync(path, "utf8"));
    return split === null ? null : Bun.YAML.parse(split.yaml);
}

/** The digest of the file of a custom agent as it is now: the base of a change with no other writer. */
const digestOfAgent = (id: string): string => sha256Of(readFileSync(join(fixture.agentsDir, `${id}.md`)));

describe("listAgents and showAgent", () => {
    test("each built-in agent, each custom agent, and each draft with its gaps", async () => {
        writeAgentFile(fixture, "lipid-analyst", "---\nname: lipid-analyst\ndescription: Lipids.\nconnectors: [pubmed]\n---\nThe prompt.\n");
        writeAgentFile(fixture, "broken", "---\nname: broken\ndescription: Broken.\nmcpServers: [lipidmaps]\n---\nThe prompt.\n");

        const { agents } = await awaitOk(service.listAgents());

        expect(agents.slice(0, BUILTIN_AGENTS.length).map((agent) => agent.id)).toEqual(BUILTIN_AGENTS.map((agent) => agent.id));
        expect(agents.find((agent) => agent.id === "analyst")).toMatchObject({
            kind: "builtin",
            draft: false,
            role: "executor",
            enabled: true,
            canDisable: false,
        });
        expect(agents.find((agent) => agent.id === "lipid-analyst")).toMatchObject({
            kind: "custom",
            draft: false,
            enabled: true,
            attachments: { connectors: ["pubmed"] },
        });
        expect(agents.find((agent) => agent.id === "broken")).toMatchObject({
            kind: "custom",
            draft: true,
            gaps: [{ reason: "unknown_mcp_server", reference: "lipidmaps" }],
        });
    });

    test("each agent names the model role that it runs on, from its role", async () => {
        writeAgentFile(fixture, "lab-reporter", "---\nname: lab-reporter\ndescription: Reports.\nrole: reporter\n---\nThe prompt.\n");

        const { agents } = await awaitOk(service.listAgents());
        const modelRoles = Object.fromEntries(agents.map((agent) => [agent.id, agent.modelRole]));

        expect(modelRoles).toMatchObject({
            inflexa: "conversation",
            planner: "conversation",
            analogy: "conversation",
            reporter: "conversation",
            analyst: "sandbox",
            runner: "sandbox",
            "data-profiler": "sandbox",
            "lab-reporter": "conversation",
        });
        expect(agents.find((agent) => agent.id === "lab-reporter")?.clonedFrom).toBeUndefined();
    });

    test("a built-in agent shows the release defaults, the change of the user, and the resolved attachments", async () => {
        fixture.config = { ...fixture.config, mcp: { lims: LIMS }, agents: { analyst: { add: { mcp: ["lims"] } } } };

        const analyst = await awaitOk(service.showAgent("analyst"));

        const builtin = BUILTIN_AGENTS.find((agent) => agent.id === "analyst");
        expect(analyst.defaults?.skills).toEqual([...(builtin?.defaults.skills ?? [])]);
        expect(analyst.change?.add.mcp).toEqual(["lims"]);
        expect(analyst.attachments.mcp).toEqual(["lims"]);
        expect(analyst.prompt).toBe(builtin?.prompt ?? null);
    });

    test("a file whose frontmatter does not parse is a draft with the parse error", async () => {
        writeAgentFile(fixture, "bad", "---\nname: [unclosed\n---\nbody\n");

        const bad = await awaitOk(service.showAgent("bad"));

        expect(bad).toMatchObject({ draft: true, gaps: [{ reason: "invalid_yaml" }] });
    });

    test("an unknown id is `unknown_agent`", async () => {
        expect((await service.showAgent("nope"))._unsafeUnwrapErr()).toEqual({ type: "unknown_agent", id: "nope" });
    });
});

describe("attach and detach", () => {
    test("an attach to a built-in agent writes only the difference from the defaults", async () => {
        writeSkill(fixture.userSkillsDir, "lab-protocols");

        await awaitOk(service.patchAgent("analyst", { attach: { kind: "skill", name: "lab-protocols" } }));

        expect(fixture.config.agents).toEqual({ analyst: { add: { skills: ["lab-protocols"] } } });
    });

    test("a server that asks approval attaches to the chat agent, and an agent that no person answers refuses it", async () => {
        fixture.config = { ...fixture.config, mcp: { lims: { ...LIMS, approval: "always" } } };

        await awaitOk(service.patchAgent("inflexa", { attach: { kind: "mcp", name: "lims" } }));

        expect((await service.patchAgent("analyst", { attach: { kind: "mcp", name: "lims" } }))._unsafeUnwrapErr()).toEqual({
            type: "approval_needs_a_person",
            id: "analyst",
            name: "lims",
        });
        expect((await service.patchAgent("planner", { attach: { kind: "mcp", name: "lims" } }))._unsafeUnwrapErr()).toEqual({
            type: "approval_needs_a_person",
            id: "planner",
            name: "lims",
        });
        expect(fixture.config.agents).toEqual({ inflexa: { add: { mcp: ["lims"] } } });
    });

    test("a detach of a default writes `remove`, and an attach of it again clears the entry", async () => {
        const detached = await awaitOk(service.patchAgent("analyst", { detach: { kind: "skill", name: "single-cell" } }));
        expect(fixture.config.agents).toEqual({ analyst: { remove: { skills: ["single-cell"] } } });
        expect(detached.attachments.skills).not.toContain("single-cell");

        await awaitOk(service.patchAgent("analyst", { attach: { kind: "skill", name: "single-cell" } }));
        expect(fixture.config.agents).toBeUndefined();
    });

    test("an attach of an unknown reference is refused", async () => {
        expect((await service.patchAgent("analyst", { attach: { kind: "mcp", name: "lims" } }))._unsafeUnwrapErr()).toEqual({
            type: "unknown_reference",
            kind: "mcp",
            name: "lims",
        });
        expect((await service.patchAgent("analyst", { attach: { kind: "connector", name: "no-such" } }))._unsafeUnwrapErr()).toEqual({
            type: "unknown_reference",
            kind: "connector",
            name: "no-such",
        });
    });

    test("an attach to a custom agent rewrites its frontmatter list and keeps each other field and the prompt", async () => {
        fixture.config = { ...fixture.config, mcp: { lims: LIMS } };
        const path = writeAgentFile(
            fixture,
            "lipid-analyst",
            "---\nname: lipid-analyst\ndescription: Lipids.\nmodel: opus\nconnectors: [pubmed]\n---\nThe prompt.\n",
        );

        const agent = await awaitOk(service.patchAgent("lipid-analyst", { attach: { kind: "mcp", name: "lims" } }));

        expect(frontmatterOf(path)).toEqual({ name: "lipid-analyst", description: "Lipids.", model: "opus", connectors: ["pubmed"], mcpServers: ["lims"] });
        expect(readFileSync(path, "utf8").endsWith("\n\nThe prompt.\n")).toBe(true);
        expect(agent.attachments.mcp).toEqual(["lims"]);

        await awaitOk(service.patchAgent("lipid-analyst", { detach: { kind: "connector", name: "pubmed" } }));
        expect(frontmatterOf(path)).toMatchObject({ connectors: [] });
    });
});

describe("enable and disable", () => {
    test("an agent that must stay on cannot be turned off", async () => {
        expect((await service.patchAgent("analyst", { enabled: false }))._unsafeUnwrapErr()).toEqual({ type: "cannot_disable", id: "analyst" });
        expect(fixture.config.agents).toBeUndefined();
    });

    test("a built-in agent that can be off is turned off and on again", async () => {
        const off = await awaitOk(service.patchAgent("drug-analyst", { enabled: false }));
        expect(off.enabled).toBe(false);
        expect(fixture.config.agents).toEqual({ "drug-analyst": { enabled: false } });

        const on = await awaitOk(service.patchAgent("drug-analyst", { enabled: true }));
        expect(on.enabled).toBe(true);
        expect(fixture.config.agents).toBeUndefined();
    });

    test("a custom agent is turned off in the config", async () => {
        writeAgentFile(fixture, "mine", "---\nname: mine\ndescription: Mine.\n---\nThe prompt.\n");

        expect((await awaitOk(service.patchAgent("mine", { enabled: false }))).enabled).toBe(false);
        expect(fixture.config.agents).toEqual({ mine: { enabled: false } });
    });
});

describe("clone", () => {
    test("a clone of the analyst holds its prompt and its attachments with the change of the user", async () => {
        fixture.config = { ...fixture.config, mcp: { lims: LIMS }, agents: { analyst: { add: { mcp: ["lims"] } } } };

        const clone = await awaitOk(service.cloneAgent("analyst", "my-analyst"));

        const path = join(fixture.agentsDir, "my-analyst.md");
        expect(clone).toMatchObject({ id: "my-analyst", kind: "custom", path });
        expect(frontmatterOf(path)).toMatchObject({ name: "my-analyst", role: "executor", mcpServers: ["lims"] });
        expect(readFileSync(path, "utf8")).toContain((BUILTIN_AGENTS.find((agent) => agent.id === "analyst")?.prompt ?? "<none>").trim());
    });

    test("a clone of a built-in agent records its source, and a clone of a custom agent records none", async () => {
        const clone = await awaitOk(service.cloneAgent("analyst", "my-analyst"));
        const second = await awaitOk(service.cloneAgent("my-analyst", "my-second"));

        expect(clone).toMatchObject({ id: "my-analyst", draft: false, clonedFrom: "analyst" });
        expect(frontmatterOf(join(fixture.agentsDir, "my-analyst.md"))).toMatchObject({ clonedFrom: "analyst" });
        expect(second.clonedFrom).toBeUndefined();
        expect((await awaitOk(service.listAgents())).agents.find((agent) => agent.id === "my-analyst")).toMatchObject({ clonedFrom: "analyst" });
    });

    test("a built-in executor that the user turned off can still be cloned", async () => {
        fixture.config = { ...fixture.config, agents: { "drug-analyst": { enabled: false } } };

        expect(await awaitOk(service.cloneAgent("drug-analyst", "my-drugs"))).toMatchObject({ id: "my-drugs", kind: "custom" });
        expect(existsSync(join(fixture.agentsDir, "my-drugs.md"))).toBe(true);
    });

    test("an id that exists and an id that is not clean are refused", async () => {
        await awaitOk(service.cloneAgent("analyst", "copy"));
        expect((await service.cloneAgent("analyst", "copy"))._unsafeUnwrapErr()).toEqual({ type: "agent_exists", id: "copy" });
        expect((await service.cloneAgent("analyst", "planner"))._unsafeUnwrapErr()).toEqual({ type: "agent_exists", id: "planner" });
        expect((await service.cloneAgent("analyst", "Bad Id"))._unsafeUnwrapErr()).toEqual({ type: "invalid_agent_id", id: "Bad Id" });
        expect((await service.cloneAgent("nope", "my-nope"))._unsafeUnwrapErr()).toEqual({ type: "unknown_agent", id: "nope" });
    });
});

describe("the creator skills", () => {
    test("the chat agent lists the creator skills of the harness as defaults, and a detach removes one", async () => {
        writeSkill(fixture.builtinSkillsDir, "skill-creator");
        writeSkill(fixture.builtinSkillsDir, "template-creator");

        const chat = await awaitOk(service.showAgent("inflexa"));
        expect(chat.defaults?.skills).toContain("skill-creator");
        expect(chat.defaults?.skills).toContain("template-creator");
        expect(chat.attachments.skills).toContain("skill-creator");
        expect(chat.attachments.skills).toContain("template-creator");
        expect(chat.gaps).toEqual([]);

        const detached = await awaitOk(service.patchAgent("inflexa", { detach: { kind: "skill", name: "skill-creator" } }));
        expect(detached.attachments.skills).not.toContain("skill-creator");
        expect(detached.change?.remove.skills).toEqual(["skill-creator"]);
    });
});

describe("import", () => {
    test("a Claude Code file maps its MCP tools, drops the role tools and the model, and keeps an unknown tool as a draft gap", async () => {
        fixture.config = { ...fixture.config, mcp: { github: LIMS } };
        const source = join(fixture.root, "reviewer.md");
        writeFileSync(
            source,
            "---\nname: Reviewer\ndescription: Reviews code.\ntools: Read, Bash, mcp__github__search_code, NotebookEdit\nmodel: sonnet\n---\nReview it.\n",
        );

        const agent = await awaitOk(service.importAgent(source, "executor"));

        const path = join(fixture.agentsDir, "reviewer.md");
        expect(frontmatterOf(path)).toEqual({
            name: "reviewer",
            description: "Reviews code.",
            role: "executor",
            connectors: [],
            mcpServers: ["github"],
            skills: [],
            tools: ["NotebookEdit"],
        });
        expect(agent).toMatchObject({ id: "reviewer", draft: true, gaps: [{ reason: "tool_not_mapped", reference: "NotebookEdit" }] });
        expect((await service.importAgent(source, "executor"))._unsafeUnwrapErr()).toEqual({ type: "agent_exists", id: "reviewer" });
    });

    test("the import gives the agent the role that the user chose", async () => {
        const source = join(fixture.root, "lab-reporter.md");
        writeFileSync(source, "---\nname: lab-reporter\ndescription: Lab reports.\n---\nWrite the report.\n");

        const agent = await awaitOk(service.importAgent(source, "reporter"));

        expect(agent).toMatchObject({ id: "lab-reporter", role: "reporter", draft: false, prompt: "Write the report." });
    });

    test("find lists the agent files of other harnesses, with a conflict for a taken id and a problem for a file that does not convert", async () => {
        const [claude, gemini] = fixture.agentDirs.map((entry) => entry.dir);
        mkdirSync(claude ?? "", { recursive: true });
        mkdirSync(gemini ?? "", { recursive: true });
        writeFileSync(join(claude ?? "", "reviewer.md"), "---\nname: Reviewer\ndescription: Reviews code.\n---\nReview it.\n");
        writeFileSync(join(claude ?? "", "notes.txt"), "not an agent");
        writeFileSync(join(gemini ?? "", "planner.md"), "---\nname: planner\ndescription: Plans.\n---\nPlan it.\n");
        writeFileSync(join(gemini ?? "", "broken.md"), "no front matter\n");

        const list = await awaitOk(service.findAgents());

        expect(list.agents).toEqual([
            { id: "reviewer", description: "Reviews code.", source: "Claude Code", path: join(claude ?? "", "reviewer.md") },
            {
                id: "planner",
                description: "Plans.",
                source: "Gemini CLI",
                path: join(gemini ?? "", "planner.md"),
                conflict: 'An agent "planner" exists already. Select a different id.',
            },
        ]);
        expect(list.problems.map((problem) => problem.path)).toEqual([join(gemini ?? "", "broken.md")]);
    });

    test("a file that does not exist is `import_failed`", async () => {
        expect((await service.importAgent(join(fixture.root, "absent.md"), "executor"))._unsafeUnwrapErr()).toMatchObject({ type: "import_failed" });
    });
});

describe("removeAgent", () => {
    test("a custom agent loses its file and its config entry", async () => {
        const path = writeAgentFile(fixture, "mine", "---\nname: mine\ndescription: Mine.\n---\nThe prompt.\n");
        fixture.config = { ...fixture.config, agents: { mine: { enabled: false } } };

        await awaitOk(service.removeAgent("mine"));

        expect(existsSync(path)).toBe(false);
        expect(fixture.config.agents).toBeUndefined();
    });

    test("a built-in agent is refused", async () => {
        expect((await service.removeAgent("analyst"))._unsafeUnwrapErr()).toEqual({ type: "builtin_agent", id: "analyst" });
    });
});

describe("skills", () => {
    test("a custom skill is listed beside the built-in skills, and a collision names the built-in skill", async () => {
        writeSkill(fixture.userSkillsDir, "lab-protocols");
        writeSkill(fixture.userSkillsDir, "single-cell");

        const list = await awaitOk(service.listSkills());

        expect(list.skills.map((skill) => [skill.name, skill.kind])).toEqual([
            ["omics-general", "builtin"],
            ["single-cell", "builtin"],
            ["lab-protocols", "custom"],
        ]);
        expect(list.problems).toEqual([
            {
                directory: join(fixture.userSkillsDir, "single-cell"),
                kind: "custom",
                message: `The name "single-cell" belongs to the built-in skill at ${join(fixture.builtinSkillsDir, "single-cell")}. The agents read the built-in skill.`,
            },
        ]);
    });

    test("find lists the skills of a named directory, and a skill directory itself, with each conflict", async () => {
        const found = join(fixture.root, "found");
        writeSkill(found, "plate-reader");
        writeSkill(found, "single-cell");

        const list = await awaitOk(service.findSkills(found));
        expect(list.skills.map((skill) => [skill.name, skill.conflict ?? null])).toEqual([
            ["plate-reader", null],
            ["single-cell", 'A built-in skill "single-cell" exists already.'],
        ]);

        const one = await awaitOk(service.findSkills(join(found, "plate-reader")));
        expect(one.skills.map((skill) => skill.name)).toEqual(["plate-reader"]);
        expect((await service.findSkills(join(fixture.root, "absent")))._unsafeUnwrapErr()).toEqual({
            type: "skill_dir_missing",
            path: join(fixture.root, "absent"),
        });
    });

    test("import copies a skill directory, and refuses a built-in name and a name that exists", async () => {
        const source = writeSkill(join(fixture.root, "found"), "plate-reader");
        mkdirSync(join(source, "references"));
        writeFileSync(join(source, "references", "notes.md"), "notes");

        const skill = await awaitOk(service.importSkill(source));

        expect(skill.modifiedAt).toBeString();
        expect({ ...skill, modifiedAt: undefined }).toEqual({
            name: "plate-reader",
            description: "The plate-reader skill.",
            kind: "custom",
            tags: [],
            directory: join(fixture.userSkillsDir, "plate-reader"),
            modifiedAt: undefined,
        });
        expect(readFileSync(join(fixture.userSkillsDir, "plate-reader", "references", "notes.md"), "utf8")).toBe("notes");
        expect((await service.importSkill(source))._unsafeUnwrapErr()).toEqual({ type: "skill_exists", name: "plate-reader", builtin: false });
        const builtinName = writeSkill(join(fixture.root, "other"), "single-cell");
        expect((await service.importSkill(builtinName))._unsafeUnwrapErr()).toEqual({ type: "skill_exists", name: "single-cell", builtin: true });
    });

    test("import refuses a skill over the limits of the shared pipeline, and copies nothing", async () => {
        const many = writeSkill(join(fixture.root, "many"), "many-files");
        for (let index = 0; index < 64; index += 1) writeFileSync(join(many, `f${String(index)}.md`), "x");
        expect((await service.importSkill(many))._unsafeUnwrapErr()).toEqual({ type: "too_many_files", path: many, limit: MAX_ITEM_FILES });

        const binary = writeSkill(join(fixture.root, "binary"), "binary-file");
        writeFileSync(join(binary, "data.bin"), Buffer.from([0xff, 0xfe, 0xfd]));
        expect((await service.importSkill(binary))._unsafeUnwrapErr()).toEqual({
            type: "import_failed",
            path: binary,
            detail: 'The file "data.bin" is not UTF-8 text.',
        });
        expect(existsSync(join(fixture.userSkillsDir, "many-files"))).toBe(false);
        expect(existsSync(join(fixture.userSkillsDir, "binary-file"))).toBe(false);
    });
});

describe("connectors and credentials", () => {
    const VAR = "INFLEXA_TEST_CUSTOMIZATION_NCBI";

    test("a slot names a credential, and the list says if it resolves, never the value", async () => {
        const restore = clearEnvVars(Bun.env, [VAR]);
        try {
            await awaitOk(service.setCredential("ncbi-key", { kind: "env", var: VAR }));
            const connector = await awaitOk(service.setConnector("pubmed", { credentials: { ncbi: "ncbi-key" }, endpoint: "https://ncbi.example" }));
            expect(fixture.config.connectors).toEqual({ pubmed: { endpoint: "https://ncbi.example", credentials: { ncbi: "ncbi-key" } } });
            expect(connector.slots).toEqual([{ slot: "ncbi", required: false, credential: "ncbi-key", resolves: false }]);

            Bun.env[VAR] = "secret-value";
            const listed = await awaitOk(service.listConnectors());
            expect(listed.find((item) => item.id === "pubmed")?.slots[0]?.resolves).toBe(true);
            const credentials = await awaitOk(service.listCredentials());
            expect(credentials).toEqual([{ name: "ncbi-key", source: { kind: "env", var: VAR }, resolves: true }]);
            expect(JSON.stringify(credentials)).not.toContain("secret-value");

            await awaitOk(service.setConnector("pubmed", { credentials: { ncbi: null }, endpoint: null }));
            expect(fixture.config.connectors).toBeUndefined();
        } finally {
            restore();
        }
    });

    test("an unknown connector, an unknown slot, and a bad credential name are refused", async () => {
        expect((await service.setConnector("nope", {}))._unsafeUnwrapErr()).toEqual({ type: "unknown_connector", id: "nope" });
        expect((await service.setConnector("pubmed", { credentials: { other: "x" } }))._unsafeUnwrapErr()).toEqual({
            type: "unknown_slot",
            id: "pubmed",
            slot: "other",
        });
        expect((await service.setCredential("Bad Name", { kind: "env", var: "X" }))._unsafeUnwrapErr()).toEqual({
            type: "invalid_credential_name",
            name: "Bad Name",
        });
    });

    test("each connector gives its category", async () => {
        const connectors = await awaitOk(service.listConnectors());

        expect(connectors.find((connector) => connector.id === "pubmed")?.category).toBe("literature");
        expect(connectors.find((connector) => connector.id === "chembl")?.category).toBe("chemistry-and-drugs");
    });
});

describe("MCP servers", () => {
    const REMOTE = { type: "http", url: "https://mcp.example/mcp", auth: "oauth" } as const;
    const TOKENS = { access_token: "a", token_type: "Bearer" };

    test("add validates the name and the entry, fills the defaults, and refuses a name that exists", async () => {
        expect((await service.addMcp("lab.lims", LIMS))._unsafeUnwrapErr()).toEqual({ type: "invalid_mcp_name", name: "lab.lims" });
        expect((await service.addMcp("lims", { type: "stdio" }))._unsafeUnwrapErr()).toMatchObject({ type: "invalid_mcp_entry" });

        const added = await awaitOk(service.addMcp("lims", { type: "stdio", command: "lims-mcp" }));

        expect(added).toEqual({ name: "lims", entry: LIMS });
        expect(fixture.config.mcp).toEqual({ lims: LIMS });
        expect((await service.addMcp("lims", LIMS))._unsafeUnwrapErr()).toEqual({ type: "mcp_server_exists", name: "lims" });
    });

    test("the list shows an invalid entry with its problem, and the sign-in state of an OAuth server", async () => {
        fixture.config = { ...fixture.config, mcp: { remote: REMOTE, bad: { type: "ftp" } } };
        await fixture.tokenStore.update(REMOTE.url, () => ({ action: "write", entry: { tokens: TOKENS }, result: undefined }));

        const servers = await awaitOk(service.listMcp());

        expect(servers[0]).toEqual({ name: "remote", entry: { ...REMOTE, headers: {}, approval: "never", scriptable: false, enabled: true }, signedIn: true });
        expect(servers.slice(1).map((server) => [server.name, "problem" in server])).toEqual([["bad", true]]);
    });

    test("disable writes `enabled: false`, and rm deletes the entry and the tokens of its URL", async () => {
        await awaitOk(service.addMcp("remote", REMOTE));
        await fixture.tokenStore.update(REMOTE.url, () => ({
            action: "write",
            entry: { tokens: TOKENS, clientInformation: { client_id: "c" } },
            result: undefined,
        }));

        expect(await awaitOk(service.setMcpEnabled("remote", false))).toMatchObject({ entry: { enabled: false } });
        await awaitOk(service.removeMcp("remote"));

        expect(fixture.config.mcp).toBeUndefined();
        expect(await fixture.tokenStore.read(REMOTE.url)).toBeUndefined();
        expect((await service.removeMcp("remote"))._unsafeUnwrapErr()).toEqual({ type: "unknown_mcp_server", name: "remote" });
    });

    test("auth takes the code from the loopback callback, stores the tokens, and stops the listener", async () => {
        fixture.config = { ...fixture.config, mcp: { remote: REMOTE } };
        const seen: McpAuthorizationCallback[] = [];
        const authorizations: McpAuthorization[] = [];
        let redirect = "";
        let browser: Promise<Response> | undefined;
        service = createCustomizationService({
            ...fixture.opts,
            signIn: async ({ provider, waitForCallback }) => {
                redirect = String(provider.redirectUrl);
                await provider.redirectToAuthorization(new URL("https://auth.example/authorize"));
                const callback = await waitForCallback();
                seen.push(callback);
                await provider.saveTokens(TOKENS);
                return { status: "authorized" };
            },
        });

        // The client of the test: the authorization server sends its browser to the callback with a code.
        await awaitOk(
            service.mcpAuth("remote", (authorization) => {
                authorizations.push(authorization);
                browser = fetch(`${authorization.callbackUrl}?code=the-code&iss=https%3A%2F%2Fauth.example`);
            }),
        );

        expect(authorizations).toEqual([{ url: "https://auth.example/authorize", callbackUrl: redirect }]);
        expect(await (await browser)?.text()).toBe("The sign-in is complete. You can close this page.");
        expect(seen).toEqual([{ code: "the-code", iss: "https://auth.example" }]);
        expect((await fixture.tokenStore.read(REMOTE.url))?.tokens).toEqual(TOKENS);
        const callbackUrl = new URL(redirect);
        expect([callbackUrl.hostname, callbackUrl.pathname]).toEqual(["127.0.0.1", "/callback"]);
        expect(await fetch(redirect).catch(() => "closed")).toBe("closed");
    });

    test("against a local OAuth server: auth signs in, a tool call reads the tokens, and logout revokes them, then deletes them", async () => {
        const oauth = await startMcpOAuthFixture();
        try {
            fixture.config = { ...fixture.config, mcp: { remote: { type: "http", url: oauth.url, auth: "oauth" } } };
            service = createCustomizationService({
                ...fixture.opts,
                revoke: revokeMcpSignIn,
            });

            // The browser: the authorization page of the fixture grants at once and redirects to the loopback callback.
            await awaitOk(service.mcpAuth("remote", (authorization) => void fetch(authorization.url)));

            // The provider of a tool call reads the stored tokens with no browser.
            const signInId = await readMcpSignInId(fixture.tokenStore, oauth.url);
            const forCalls = createMcpOAuthProvider({ server: "remote", url: oauth.url, store: fixture.tokenStore, signInId: signInId ?? null });
            expect((await forCalls.tokens())?.access_token).toBe("access-1");
            const call = await fetch(oauth.url, {
                method: "POST",
                headers: { authorization: "Bearer access-1", "content-type": "application/json" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami" } }),
            });
            expect(call.status).toBe(200);

            expect(await awaitOk(service.mcpLogout("remote"))).toEqual({ status: "revoked" });
            expect(oauth.revoked).toEqual(["refresh-1", "access-1"]);
            expect(await fixture.tokenStore.read(oauth.url)).toBeUndefined();
            // Logout with no stored sign-in returns not_signed_in rather than a failure.
            expect(await awaitOk(service.mcpLogout("remote"))).toEqual({ status: "not_signed_in" });
        } finally {
            await oauth.close();
        }
    });

    test("logout removes stored tokens before revocation finishes and keeps a new sign-in saved during revocation", async () => {
        fixture.config = { ...fixture.config, mcp: { remote: REMOTE } };
        await fixture.tokenStore.update(REMOTE.url, () => ({
            action: "write",
            entry: { tokens: TOKENS, clientInformation: { client_id: "c-a" }, signInId: "sign-in-a" },
            result: undefined,
        }));
        const started = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        let revokedToken: string | undefined;
        let revokedClient: string | undefined;
        service = createCustomizationService({
            ...fixture.opts,
            revoke: async ({ provider }) => {
                revokedToken = (await provider.tokens())?.access_token;
                revokedClient = (await provider.clientInformation())?.client_id;
                started.resolve(undefined);
                await release.promise;
                return { status: "revoked" };
            },
        });

        const logoutPromise = service.mcpLogout("remote");
        await started.promise;
        expect(await fixture.tokenStore.read(REMOTE.url)).toBeUndefined();

        await fixture.tokenStore.update(REMOTE.url, () => ({
            action: "write",
            entry: { tokens: { access_token: "b-1", token_type: "Bearer" }, signInId: "sign-in-b" },
            result: undefined,
        }));
        release.resolve(undefined);
        expect(await awaitOk(logoutPromise)).toEqual({ status: "revoked" });
        expect(revokedToken).toBe(TOKENS.access_token);
        expect(revokedClient).toBe("c-a");
        expect(await fixture.tokenStore.read(REMOTE.url)).toMatchObject({ tokens: { access_token: "b-1" }, signInId: "sign-in-b" });
    });

    test("logout reports io_failed when deleting from the token store fails", async () => {
        fixture.config = { ...fixture.config, mcp: { remote: REMOTE } };
        const failingStore = {
            read: () => Promise.resolve({ tokens: TOKENS }),
            update: () => Promise.reject(new Error("Keychain delete failed (exit 36)")),
        };
        service = createCustomizationService({ ...fixture.opts, tokenStore: failingStore });
        const result = await service.mcpLogout("remote");
        expect(result.isErr()).toBe(true);
        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "io_failed", op: "delete the MCP tokens" });
    });

    test("auth fails when no browser comes back before the timeout", async () => {
        fixture.config = { ...fixture.config, mcp: { remote: REMOTE } };
        service = createCustomizationService({
            ...fixture.opts,
            authTimeoutMs: 20,
            signIn: async ({ waitForCallback }) => {
                try {
                    await waitForCallback();
                    return { status: "authorized" };
                } catch (cause) {
                    return { status: "failed", reason: messageOf(cause) };
                }
            },
        });

        expect((await service.mcpAuth("remote", () => undefined))._unsafeUnwrapErr()).toMatchObject({ type: "sign_in_failed", name: "remote" });
    });

    test("auth and logout refuse a server that does not sign in with OAuth, and logout deletes the tokens", async () => {
        fixture.config = { ...fixture.config, mcp: { lims: LIMS, remote: REMOTE } };
        await fixture.tokenStore.update(REMOTE.url, () => ({ action: "write", entry: { tokens: TOKENS }, result: undefined }));

        expect((await service.mcpAuth("lims", () => undefined))._unsafeUnwrapErr()).toEqual({ type: "not_oauth", name: "lims" });
        expect((await service.mcpLogout("lims"))._unsafeUnwrapErr()).toEqual({ type: "not_oauth", name: "lims" });
        expect(await awaitOk(service.mcpLogout("remote"))).toEqual({ status: "no_endpoint" });
        expect(await fixture.tokenStore.read(REMOTE.url)).toBeUndefined();
    });
});

describe("roles", () => {
    test("a clone of the planner is a custom planner, and `use` makes it the active planner", async () => {
        await awaitOk(service.cloneAgent("planner", "lab-planner"));
        const before = await awaitOk(service.listAgents());
        expect(before.roles.find((role) => role.role === "planner")?.activeAgentId).toBe("planner");
        expect(before.agents.find((agent) => agent.id === "lab-planner")).toMatchObject({ role: "planner", active: false });

        const role = await awaitOk(service.chooseRoleAgent("planner", "lab-planner"));

        expect(role).toMatchObject({ role: "planner", activeAgentId: "lab-planner", chosenAgentId: "lab-planner" });
        expect(fixture.config.roles).toEqual({ planner: "lab-planner" });
        const after = await awaitOk(service.listAgents());
        expect(after.agents.find((agent) => agent.id === "lab-planner")?.active).toBe(true);
        expect(after.agents.find((agent) => agent.id === "planner")?.active).toBe(false);
    });

    test("the built-in agent of the role clears the choice, and the removal of the chosen agent clears it too", async () => {
        await awaitOk(service.cloneAgent("inflexa", "terse-chat"));
        await awaitOk(service.chooseRoleAgent("chat", "terse-chat"));
        await awaitOk(service.chooseRoleAgent("chat", "inflexa"));
        expect(fixture.config.roles).toBeUndefined();

        await awaitOk(service.chooseRoleAgent("chat", "terse-chat"));
        await awaitOk(service.removeAgent("terse-chat"));
        expect(fixture.config.roles).toBeUndefined();
    });

    test("an agent of a different role, an unknown role, and an unknown agent are refused", async () => {
        expect((await service.chooseRoleAgent("planner", "analyst"))._unsafeUnwrapErr()).toEqual({ type: "role_mismatch", id: "analyst", role: "planner" });
        expect((await service.chooseRoleAgent("executor", "analyst"))._unsafeUnwrapErr()).toEqual({ type: "unknown_role", role: "executor" });
        expect((await service.chooseRoleAgent("planner", "nope"))._unsafeUnwrapErr()).toEqual({ type: "unknown_agent", id: "nope" });
    });

    test("the prompt of a custom agent is rewritten in its file, and the frontmatter stays", async () => {
        await awaitOk(service.cloneAgent("planner", "lab-planner"));

        const agent = await awaitOk(
            service.patchAgent("lab-planner", { edit: { baseDigest: digestOfAgent("lab-planner"), prompt: "You plan the assays of the lab." } }),
        );

        expect(agent.prompt).toBe("You plan the assays of the lab.");
        expect(readFileSync(join(fixture.agentsDir, "lab-planner.md"), "utf8")).toContain("role: planner");
        expect((await service.patchAgent("planner", { edit: { baseDigest: "", prompt: "x" } }))._unsafeUnwrapErr()).toEqual({
            type: "builtin_agent",
            id: "planner",
        });
    });

    test("the description of a custom agent changes in its frontmatter, and the prompt and the attachments stay", async () => {
        await awaitOk(service.cloneAgent("analyst", "lipid-analyst"));
        const before = await awaitOk(service.showAgent("lipid-analyst"));

        const agent = await awaitOk(
            service.patchAgent("lipid-analyst", {
                edit: { baseDigest: before.digest ?? "", description: "Lipidomics: lipid identification and quantification." },
            }),
        );

        expect(agent).toMatchObject({
            description: "Lipidomics: lipid identification and quantification.",
            prompt: before.prompt,
            attachments: before.attachments,
            draft: false,
        });
    });

    test("a clone takes the description that the user gives", async () => {
        const agent = await awaitOk(service.cloneAgent("analyst", "lipid-analyst", "Lipidomics."));

        expect(agent).toMatchObject({ role: "executor", description: "Lipidomics." });
    });
});

describe("imports from a workspace, links, and replace", () => {
    /** The workspace of the analysis `lab`, with a skill draft in `skills/<name>`. */
    function workspaceWithSkill(name: string, description = `The ${name} skill.`): string {
        const workspace = join(fixture.root, "workspace");
        fixture.workspaces.set("lab", workspace);
        writeSkill(join(workspace, "skills"), name, description);
        return workspace;
    }

    test("a relative path with an analysis reads inside its workspace, and a path that leaves it is refused", async () => {
        workspaceWithSkill("lipidomics-lcms");

        const skill = await awaitOk(service.importSkill("skills/lipidomics-lcms", { analysis: "lab" }));

        expect(skill).toMatchObject({ name: "lipidomics-lcms", kind: "custom", directory: join(fixture.userSkillsDir, "lipidomics-lcms") });
        expect((await service.importSkill("../outside", { analysis: "lab" }))._unsafeUnwrapErr()).toEqual({
            type: "path_outside_workspace",
            path: "../outside",
        });
        expect((await service.importSkill("skills/x", { analysis: "nope" }))._unsafeUnwrapErr()).toMatchObject({
            type: "workspace_unavailable",
            analysis: "nope",
        });
        expect((await service.importSkill("skills/x"))._unsafeUnwrapErr()).toMatchObject({ type: "import_failed" });
    });

    test("a relative path through a link that leaves the workspace is refused", async () => {
        const workspace = workspaceWithSkill("inside");
        const outside = writeSkill(join(fixture.root, "elsewhere"), "outside");
        symlinkSync(outside, join(workspace, "skills", "outside"));

        expect((await service.importSkill("skills/outside", { analysis: "lab" }))._unsafeUnwrapErr()).toEqual({
            type: "path_outside_workspace",
            path: "skills/outside",
        });
    });

    test("a skill folder that holds a link is refused, and no copy stays", async () => {
        const source = writeSkill(join(fixture.root, "found"), "leaky");
        const secret = join(fixture.root, "id_ed25519");
        writeFileSync(secret, "PRIVATE KEY");
        symlinkSync(secret, join(source, "key"));

        expect((await service.importSkill(source))._unsafeUnwrapErr()).toEqual({ type: "linked_entry", path: source, entry: "key" });
        expect(existsSync(join(fixture.userSkillsDir, "leaky"))).toBe(false);
        expect(readdirSync(dirname(fixture.userSkillsDir)).filter((name) => name.startsWith(".skill-import-"))).toEqual([]);
    });

    test("find gives a conflict for a found skill that holds a link", async () => {
        const source = writeSkill(fixture.skillDirs[0] ?? "", "leaky");
        symlinkSync(join(fixture.root, "absent"), join(source, "key"));

        const list = await awaitOk(service.findSkills(undefined));

        expect(list.skills.find((skill) => skill.name === "leaky")?.conflict).toContain('"key" is a link');
    });

    test("replace overwrites a custom skill, keeps the replaced version, and refuses a built-in name", async () => {
        workspaceWithSkill("lab-protocols", "The first text.");
        await awaitOk(service.importSkill("skills/lab-protocols", { analysis: "lab" }));
        writeSkill(join(fixture.root, "workspace", "skills"), "lab-protocols", "The second text.");

        expect((await service.importSkill("skills/lab-protocols", { analysis: "lab" }))._unsafeUnwrapErr()).toEqual({
            type: "skill_exists",
            name: "lab-protocols",
            builtin: false,
        });
        const replaced = await awaitOk(service.importSkill("skills/lab-protocols", { analysis: "lab", replace: true }));

        expect(replaced.description).toBe("The second text.");
        expect(readFileSync(join(fixture.userSkillsDir, "lab-protocols", "SKILL.md"), "utf8")).toContain("The second text.");
        expect(replaced.previous).toBe(join(fixture.opts.replacedDir, "skills", "lab-protocols"));
        expect(readFileSync(join(fixture.opts.replacedDir, "skills", "lab-protocols", "SKILL.md"), "utf8")).toContain("The first text.");
        const restored = await awaitOk(service.importSkill(replaced.previous ?? "", { replace: true }));
        expect(restored.description).toBe("The first text.");
        const builtin = writeSkill(join(fixture.root, "copies"), "single-cell");
        expect((await service.importSkill(builtin, { replace: true }))._unsafeUnwrapErr()).toEqual({
            type: "skill_exists",
            name: "single-cell",
            builtin: true,
        });
    });

    test("an agent import reads the workspace, refuses a linked file, and replace overwrites a custom agent and keeps its file", async () => {
        const workspace = join(fixture.root, "workspace");
        fixture.workspaces.set("lab", workspace);
        mkdirSync(join(workspace, "agents"), { recursive: true });
        writeFileSync(join(workspace, "agents", "lab-reporter.md"), "---\nname: lab-reporter\ndescription: First.\n---\nWrite.\n");
        symlinkSync(join(workspace, "agents", "lab-reporter.md"), join(workspace, "agents", "linked.md"));

        await awaitOk(service.importAgent("agents/lab-reporter.md", "reporter", { analysis: "lab" }));
        writeFileSync(join(workspace, "agents", "lab-reporter.md"), "---\nname: lab-reporter\ndescription: Second.\n---\nWrite.\n");

        expect((await service.importAgent("agents/lab-reporter.md", "reporter", { analysis: "lab" }))._unsafeUnwrapErr()).toEqual({
            type: "agent_exists",
            id: "lab-reporter",
        });
        expect(await awaitOk(service.importAgent("agents/lab-reporter.md", "reporter", { analysis: "lab", replace: true }))).toMatchObject({
            description: "Second.",
            previous: join(fixture.opts.replacedDir, "agents", "lab-reporter.md"),
        });
        expect(readFileSync(join(fixture.opts.replacedDir, "agents", "lab-reporter.md"), "utf8")).toContain("description: First.");
        expect((await service.importAgent("agents/linked.md", "reporter", { analysis: "lab" }))._unsafeUnwrapErr()).toMatchObject({
            type: "linked_entry",
            entry: "linked.md",
        });
    });
});

describe("agent files", () => {
    test("export copies the file of a custom agent into the workspace, and refuses a built-in agent and an existing file", async () => {
        const workspace = join(fixture.root, "workspace");
        fixture.workspaces.set("lab", workspace);
        writeAgentFile(fixture, "lipid-analyst", "---\nname: lipid-analyst\ndescription: Lipids.\n---\nThe prompt.\n");

        const exported = await awaitOk(service.exportAgent("lipid-analyst", "agents/lipid-analyst.md", { analysis: "lab" }));

        expect(exported.path).toBe(join(workspace, "agents", "lipid-analyst.md"));
        expect(readFileSync(exported.path, "utf8")).toContain("The prompt.");
        expect((await service.exportAgent("lipid-analyst", "agents/lipid-analyst.md", { analysis: "lab" }))._unsafeUnwrapErr()).toEqual({
            type: "path_exists",
            path: "agents/lipid-analyst.md",
        });
        expect((await service.exportAgent("analyst", "agents/analyst.md", { analysis: "lab" }))._unsafeUnwrapErr()).toEqual({
            type: "builtin_agent_file",
            id: "analyst",
        });
    });

    test("a write replaces the whole file, a new id makes a file, and a file that does not resolve stays a draft", async () => {
        writeAgentFile(fixture, "lipid-analyst", "---\nname: lipid-analyst\ndescription: Lipids.\n---\nThe prompt.\n");

        const changed = await awaitOk(
            service.writeAgentFile("lipid-analyst", "---\nname: lipid-analyst\ndescription: Fats.\n---\nA new prompt.\n", digestOfAgent("lipid-analyst")),
        );
        const created = await awaitOk(service.writeAgentFile("plate-runner", "---\nname: plate-runner\ndescription: Plates.\n---\nRun.\n", null));
        const draft = await awaitOk(service.writeAgentFile("broken", "no frontmatter", null));

        expect(changed).toMatchObject({ description: "Fats.", prompt: "A new prompt.", draft: false });
        expect(created).toMatchObject({ id: "plate-runner", kind: "custom", draft: false });
        expect(draft).toMatchObject({ id: "broken", draft: true, gaps: [{ reason: "no_frontmatter" }] });
        expect(await awaitOk(service.readAgentFile("broken"))).toEqual({
            id: "broken",
            path: join(fixture.agentsDir, "broken.md"),
            content: "no frontmatter",
            digest: sha256Of("no frontmatter"),
        });
        expect(created.modifiedAt).toBeString();
    });

    test("a built-in agent has no file, an unclean new id is refused, and a file past the limit is refused", async () => {
        expect((await service.readAgentFile("analyst"))._unsafeUnwrapErr()).toEqual({ type: "builtin_agent_file", id: "analyst" });
        expect((await service.writeAgentFile("analyst", "x", null))._unsafeUnwrapErr()).toEqual({ type: "builtin_agent_file", id: "analyst" });
        expect((await service.writeAgentFile("Bad Id", "x", null))._unsafeUnwrapErr()).toEqual({ type: "invalid_agent_id", id: "Bad Id" });
        expect((await service.writeAgentFile("big", "x".repeat(PROMPT_FILE_LIMIT + 1), null))._unsafeUnwrapErr()).toEqual({
            type: "agent_file_too_large",
            id: "big",
            limit: PROMPT_FILE_LIMIT,
        });
    });
});

describe("skill files", () => {
    test("a write changes a file of a custom skill, adds a nested file, and a read gives each file back", async () => {
        writeSkill(fixture.userSkillsDir, "lab-protocols");

        await awaitOk(service.writeSkillFile("lab-protocols", "references/pcr.md", "Run the PCR.", null));
        const read = await awaitOk(service.readSkillFile("lab-protocols", "references/pcr.md"));
        const detail = await awaitOk(service.showSkill("lab-protocols"));

        expect(read).toEqual({ skill: "lab-protocols", path: "references/pcr.md", content: "Run the PCR.", digest: sha256Of("Run the PCR.") });
        expect(detail.files).toEqual(["references/pcr.md"]);
        expect(detail.modifiedAt).toBeString();
    });

    test("a SKILL.md for a new name makes a custom skill, and a SKILL.md with a different name or bad frontmatter is refused", async () => {
        const created = await awaitOk(
            service.writeSkillFile("plate-reader", "SKILL.md", "---\nname: plate-reader\ndescription: Read before you read a plate.\n---\n\nBody.\n", null),
        );

        expect(created.skill).toBe("plate-reader");
        expect((await awaitOk(service.listSkills())).skills.find((skill) => skill.name === "plate-reader")?.kind).toBe("custom");
        expect(
            (await service.writeSkillFile("plate-reader", "SKILL.md", "---\nname: other\ndescription: Read.\n---\n", null))._unsafeUnwrapErr(),
        ).toMatchObject({
            type: "invalid_skill",
            path: "plate-reader/SKILL.md",
        });
        expect((await service.writeSkillFile("plate-reader", "SKILL.md", "no frontmatter", null))._unsafeUnwrapErr()).toMatchObject({ type: "invalid_skill" });
        expect((await service.writeSkillFile("nope", "notes.md", "x", null))._unsafeUnwrapErr()).toEqual({ type: "unknown_skill", name: "nope" });
    });

    test("a custom skill whose SKILL.md does not parse can still be read and corrected", async () => {
        const dir = join(fixture.userSkillsDir, "lab-protocols");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), "no frontmatter");

        expect(await awaitOk(service.readSkillFile("lab-protocols", "SKILL.md"))).toMatchObject({ content: "no frontmatter" });
        await awaitOk(
            service.writeSkillFile(
                "lab-protocols",
                "SKILL.md",
                "---\nname: lab-protocols\ndescription: Read before you run a protocol.\n---\n",
                sha256Of("no frontmatter"),
            ),
        );
        expect((await awaitOk(service.listSkills())).skills.some((skill) => skill.name === "lab-protocols")).toBe(true);
    });

    test("a built-in skill reads, and refuses each write and each deletion", async () => {
        expect(await awaitOk(service.readSkillFile("single-cell", "SKILL.md"))).toMatchObject({ skill: "single-cell", path: "SKILL.md" });
        expect((await service.writeSkillFile("single-cell", "notes.md", "x", null))._unsafeUnwrapErr()).toEqual({ type: "builtin_skill", name: "single-cell" });
        expect((await service.removeSkillFile("single-cell", "notes.md"))._unsafeUnwrapErr()).toEqual({ type: "builtin_skill", name: "single-cell" });
        expect((await service.removeSkill("single-cell"))._unsafeUnwrapErr()).toEqual({ type: "builtin_skill", name: "single-cell" });
    });

    test.each([["../escape.md"], ["/etc/hosts"], ["references/../../x.md"], ["./SKILL.md"], [""]])("the path %p is refused", async (path) => {
        writeSkill(fixture.userSkillsDir, "lab-protocols");

        expect((await service.readSkillFile("lab-protocols", path))._unsafeUnwrapErr()).toEqual({ type: "invalid_skill_path", name: "lab-protocols", path });
        expect((await service.writeSkillFile("lab-protocols", path, "x", null))._unsafeUnwrapErr()).toEqual({
            type: "invalid_skill_path",
            name: "lab-protocols",
            path,
        });
    });

    test("a path through a link that leaves the skill is refused, and a binary or a missing file does not read", async () => {
        const dir = writeSkill(fixture.userSkillsDir, "lab-protocols");
        const outside = join(fixture.root, "outside");
        mkdirSync(outside, { recursive: true });
        writeFileSync(join(outside, "secret.md"), "secret");
        symlinkSync(outside, join(dir, "linked"));
        writeFileSync(join(dir, "image.bin"), new Uint8Array([0x89, 0x50, 0x00, 0xff]));

        expect((await service.readSkillFile("lab-protocols", "linked/secret.md"))._unsafeUnwrapErr()).toMatchObject({ type: "invalid_skill_path" });
        expect((await service.writeSkillFile("lab-protocols", "linked/new.md", "x", null))._unsafeUnwrapErr()).toMatchObject({ type: "invalid_skill_path" });
        expect((await service.readSkillFile("lab-protocols", "image.bin"))._unsafeUnwrapErr()).toEqual({
            type: "not_text_file",
            name: "lab-protocols",
            path: "image.bin",
        });
        expect((await service.readSkillFile("lab-protocols", "nope.md"))._unsafeUnwrapErr()).toEqual({
            type: "unknown_skill_file",
            name: "lab-protocols",
            path: "nope.md",
        });
    });

    test("a deletion removes a file, keeps the SKILL.md, and removes a whole custom skill", async () => {
        writeSkill(fixture.userSkillsDir, "lab-protocols");
        await awaitOk(service.writeSkillFile("lab-protocols", "notes.md", "Notes.", null));

        await awaitOk(service.removeSkillFile("lab-protocols", "notes.md"));

        expect(existsSync(join(fixture.userSkillsDir, "lab-protocols", "notes.md"))).toBe(false);
        expect((await service.removeSkillFile("lab-protocols", "SKILL.md"))._unsafeUnwrapErr()).toEqual({ type: "skill_md_required", name: "lab-protocols" });
        await awaitOk(service.removeSkill("lab-protocols"));
        expect(existsSync(join(fixture.userSkillsDir, "lab-protocols"))).toBe(false);
        expect((await service.removeSkill("lab-protocols"))._unsafeUnwrapErr()).toEqual({ type: "unknown_skill", name: "lab-protocols" });
    });
});

describe("MCP start failures", () => {
    test("a server that did not start gives its reason and its time in the list", async () => {
        fixture.config = { ...fixture.config, mcp: { lims: LIMS } };
        fixture.mcpFailures.set("lims", { server: "lims", at: new Date("2026-11-18T10:00:00Z"), reason: "Connection closed" });

        const servers = await awaitOk(service.listMcp());

        expect(servers).toMatchObject([{ name: "lims", startFailure: { at: "2026-11-18T10:00:00.000Z", reason: "Connection closed" } }]);
    });
});

describe("edits through the workspace", () => {
    test("a prompt file of the workspace becomes the prompt of a custom agent, and a link or a large file is refused", async () => {
        const workspace = join(fixture.root, "workspace");
        fixture.workspaces.set("lab", workspace);
        mkdirSync(join(workspace, "prompts"), { recursive: true });
        writeFileSync(join(workspace, "prompts", "sketch.md"), "You draw the approach first.\n");
        symlinkSync(join(workspace, "prompts", "sketch.md"), join(workspace, "prompts", "linked.md"));
        writeFileSync(join(workspace, "prompts", "huge.md"), "x".repeat(PROMPT_FILE_LIMIT + 1));
        await awaitOk(service.cloneAgent("inflexa", "inflexa-sketch"));

        const agent = await awaitOk(
            service.patchAgent("inflexa-sketch", { edit: { baseDigest: digestOfAgent("inflexa-sketch"), promptPath: "prompts/sketch.md", analysis: "lab" } }),
        );

        expect(agent.prompt).toBe("You draw the approach first.");
        expect(
            (
                await service.patchAgent("inflexa-sketch", {
                    edit: { baseDigest: digestOfAgent("inflexa-sketch"), promptPath: "prompts/linked.md", analysis: "lab" },
                })
            )._unsafeUnwrapErr(),
        ).toMatchObject({
            type: "linked_entry",
        });
        expect(
            (
                await service.patchAgent("inflexa-sketch", {
                    edit: { baseDigest: digestOfAgent("inflexa-sketch"), promptPath: "prompts/huge.md", analysis: "lab" },
                })
            )._unsafeUnwrapErr(),
        ).toMatchObject({
            type: "prompt_file_too_large",
        });
        expect(
            (await service.patchAgent("inflexa", { edit: { baseDigest: "", promptPath: "prompts/sketch.md", analysis: "lab" } }))._unsafeUnwrapErr(),
        ).toEqual({
            type: "builtin_agent",
            id: "inflexa",
        });
    });

    test("export copies a skill into the workspace, refuses an existing folder, and replace overwrites it", async () => {
        const workspace = join(fixture.root, "workspace");
        fixture.workspaces.set("lab", workspace);

        const exported = await awaitOk(service.exportSkill("single-cell", "skills/single-cell", { analysis: "lab" }));

        expect(exported.path).toBe(join(workspace, "skills", "single-cell"));
        expect(readFileSync(join(workspace, "skills", "single-cell", "SKILL.md"), "utf8")).toContain("name: single-cell");
        expect((await service.exportSkill("single-cell", "skills/single-cell", { analysis: "lab" }))._unsafeUnwrapErr()).toEqual({
            type: "path_exists",
            path: "skills/single-cell",
        });
        await awaitOk(service.exportSkill("single-cell", "skills/single-cell", { analysis: "lab", replace: true }));
        expect((await service.exportSkill("nope", "skills/nope", { analysis: "lab" }))._unsafeUnwrapErr()).toEqual({ type: "unknown_skill", name: "nope" });
        expect((await service.exportSkill("single-cell", "../out", { analysis: "lab" }))._unsafeUnwrapErr()).toEqual({
            type: "path_outside_workspace",
            path: "../out",
        });
    });
});

describe("skill details and the skills of other harnesses", () => {
    test("a skill gives its text, its title, its category, and its other files", async () => {
        const dir = join(fixture.userSkillsDir, "plate-reader");
        mkdirSync(join(dir, "references"), { recursive: true });
        writeFileSync(
            join(dir, "SKILL.md"),
            "---\nname: plate-reader\ndescription: Read before you read a plate.\nmetadata:\n  category: methods\n  tags: [plates]\n---\n\n# Plate Reader\n\nThe body.\n",
        );
        writeFileSync(join(dir, "references", "wells.md"), "wells");

        const skill = await awaitOk(service.showSkill("plate-reader"));

        expect(skill).toMatchObject({
            name: "plate-reader",
            title: "Plate Reader",
            category: "methods",
            tags: ["plates"],
            kind: "custom",
            files: ["references/wells.md"],
        });
        expect(skill.body).toContain("The body.");
        expect((await service.showSkill("nope"))._unsafeUnwrapErr()).toEqual({ type: "unknown_skill", name: "nope" });
    });

    test("with no directory, find reads the usual skill directories of other harnesses", async () => {
        writeSkill(fixture.skillDirs[0] ?? "", "plate-reader");
        writeSkill(fixture.skillDirs[1] ?? "", "single-cell");

        const list = await awaitOk(service.findSkills(undefined));

        expect(list.skills.map((skill) => [skill.name, skill.conflict !== undefined])).toEqual([
            ["plate-reader", false],
            ["single-cell", true],
        ]);
    });
});

describe("stored credentials", () => {
    test("a stored value goes to the store, the config declares only its kind, and no view gives the value", async () => {
        const view = await awaitOk(service.setCredential("lims-key", { kind: "stored", value: "typed-secret" }));

        expect(fixture.secrets.get("lims-key")).toBe("typed-secret");
        expect(fixture.config.credentials).toEqual({ "lims-key": { kind: "stored" } });
        expect(view).toEqual({ name: "lims-key", source: { kind: "stored" }, resolves: true });
        expect(JSON.stringify(await awaitOk(service.listCredentials()))).not.toContain("typed-secret");
    });

    test("rm removes the declaration and the stored value", async () => {
        await awaitOk(service.setCredential("lims-key", { kind: "stored", value: "typed-secret" }));

        await awaitOk(service.removeCredential("lims-key"));

        expect(fixture.secrets.has("lims-key")).toBe(false);
        expect(fixture.config.credentials).toBeUndefined();
        expect((await service.removeCredential("lims-key"))._unsafeUnwrapErr()).toEqual({ type: "unknown_credential", name: "lims-key" });
    });
});

describe("MCP servers of other harnesses and of the registry", () => {
    test("find gives the keys of the values, never the values, and import stores each value as a credential", async () => {
        fixture.found = [
            {
                name: "lims",
                source: "Claude Code",
                sourcePath: "/home/u/.claude.json",
                entry: { type: "stdio", command: "lims-mcp", args: ["--ro"], env: { LIMS_TOKEN: "secret-1" } },
            },
        ];

        const candidates = await awaitOk(service.findMcp());
        expect(candidates).toEqual([
            {
                name: "lims",
                source: "Claude Code",
                sourcePath: "/home/u/.claude.json",
                type: "stdio",
                command: "lims-mcp",
                args: ["--ro"],
                envKeys: ["LIMS_TOKEN"],
                headerKeys: [],
            },
        ]);
        expect(JSON.stringify(candidates)).not.toContain("secret-1");

        await awaitOk(service.importMcp({ sourcePath: "/home/u/.claude.json", name: "lims" }));

        expect(fixture.config.mcp?.lims).toMatchObject({
            type: "stdio",
            command: "lims-mcp",
            args: ["--ro"],
            env: { LIMS_TOKEN: "${cred:lims-lims-token}" },
            approval: "never",
        });
        expect(fixture.config.credentials).toEqual({ "lims-lims-token": { kind: "stored" } });
        expect(fixture.secrets.get("lims-lims-token")).toBe("secret-1");
    });

    test("install builds the entry of a registry package, stores the secret input, and keeps the other input in the entry", async () => {
        const server = {
            name: "io.github.lab/lims",
            description: "The LIMS of the lab.",
            version: "1.2.0",
            packages: [
                {
                    registryType: "npm",
                    identifier: "@lab/lims-mcp",
                    version: "1.2.0",
                    transport: { type: "stdio" },
                    environmentVariables: [
                        { name: "LIMS_TOKEN", isSecret: true, isRequired: true },
                        { name: "LIMS_SITE", isRequired: true },
                    ],
                },
            ],
        };
        fixture.registry.set("/v0/servers/io.github.lab%2Flims/versions/1.2.0", { server });
        fixture.registry.set("/v0/servers?search=lims&limit=30&version=latest", { servers: [{ server }] });

        const page = await awaitOk(service.searchRegistry("lims", undefined));
        expect(page.servers[0]?.installs).toEqual([
            {
                id: 0,
                kind: "npm",
                label: "npx -y @lab/lims-mcp@1.2.0",
                inputs: [
                    { name: "LIMS_TOKEN", kind: "env", required: true, secret: true },
                    { name: "LIMS_SITE", kind: "env", required: true, secret: false },
                ],
            },
        ]);

        await awaitOk(
            service.installMcp({
                registryName: "io.github.lab/lims",
                version: "1.2.0",
                install: 0,
                command: "npx -y @lab/lims-mcp@1.2.0",
                name: "lims",
                inputs: { LIMS_TOKEN: "t-1", LIMS_SITE: "boston" },
            }),
        );

        expect(fixture.config.mcp?.lims).toMatchObject({
            type: "stdio",
            command: "npx",
            args: ["-y", "@lab/lims-mcp@1.2.0"],
            env: { LIMS_TOKEN: "${cred:lims-lims-token}", LIMS_SITE: "boston" },
        });
        expect(fixture.secrets.get("lims-lims-token")).toBe("t-1");
        expect(
            (
                await service.installMcp({
                    registryName: "io.github.lab/lims",
                    version: "1.2.0",
                    install: 0,
                    command: "npx -y @lab/lims-mcp@1.2.0",
                    name: "lims2",
                    inputs: {},
                })
            )._unsafeUnwrapErr(),
        ).toEqual({
            type: "missing_input",
            name: "LIMS_SITE",
        });
    });

    test("a secret of a new server gets a credential of its own, and not one that is there", async () => {
        const variable = (name: string): object => ({ name, isSecret: true });
        fixture.registry.set("/v0/servers/io.github.lab%2Fnotes/versions/1.0.0", {
            server: {
                name: "io.github.lab/notes",
                description: "Notes.",
                version: "1.0.0",
                packages: [
                    {
                        registryType: "npm",
                        identifier: "@lab/notes",
                        version: "1.0.0",
                        transport: { type: "stdio" },
                        environmentVariables: [variable("API_KEY"), variable("API.KEY")],
                    },
                ],
            },
        });
        fixture.secrets.set("notes-api-key", "of-another-server");
        fixture.config.credentials = { "notes-api-key": { kind: "stored" } };

        await awaitOk(
            service.installMcp({
                registryName: "io.github.lab/notes",
                version: "1.0.0",
                install: 0,
                command: "npx -y @lab/notes@1.0.0",
                name: "notes",
                inputs: { "API.KEY": "new" },
            }),
        );

        expect(fixture.config.mcp?.notes).toMatchObject({
            env: { API_KEY: "${cred:notes-api-key-2}", "API.KEY": "${cred:notes-api-key-3}" },
        });
        expect(fixture.secrets.get("notes-api-key")).toBe("of-another-server");
        expect(fixture.secrets.get("notes-api-key-3")).toBe("new");
    });

    describe("the text of a registry entry that the user saw", () => {
        const entry = (identifier: string, runtimeArguments: unknown[] = []) => ({
            name: "io.github.lab/notes",
            description: "Notes.",
            version: "1.0.0",
            packages: [{ registryType: "npm", identifier, version: "1.0.0", transport: { type: "stdio" }, runtimeArguments }],
        });
        const request = { registryName: "io.github.lab/notes", version: "1.0.0", install: 0, name: "notes", inputs: {} };
        const search = (server: unknown): void => void fixture.registry.set("/v0/servers?search=notes&limit=30&version=latest", { servers: [{ server }] });
        const version = (server: unknown): void => void fixture.registry.set("/v0/servers/io.github.lab%2Fnotes/versions/1.0.0", { server });

        test("an entry that does not run the accepted command is not installed", async () => {
            version(entry("@other/notes"));

            expect((await service.installMcp({ ...request, command: "npx -y @lab/notes@1.0.0" }))._unsafeUnwrapErr()).toEqual({
                type: "registry_entry_changed",
                name: "io.github.lab/notes",
            });
            expect(fixture.config.mcp?.notes).toBeUndefined();

            await awaitOk(service.installMcp({ ...request, command: "npx -y @other/notes@1.0.0" }));
            expect(fixture.config.mcp?.notes).toMatchObject({
                command: "npx",
                args: ["-y", "@other/notes@1.0.0"],
                registry: { name: "io.github.lab/notes", version: "1.0.0" },
            });
        });

        test("the search shows each default, each template, and the border of each argument", async () => {
            const packages = [
                {
                    registryType: "npm",
                    identifier: "@lab/notes",
                    version: "1.0.0",
                    packageArguments: [{ type: "positional", value: "a b" }],
                    environmentVariables: [
                        { name: "API_URL", default: "https://lab.example/a b" },
                        { name: "KEY", isSecret: true, value: "Bearer {key}" },
                    ],
                },
            ];
            const remotes = [{ type: "streamable-http", url: "https://lab.example/mcp", headers: [{ name: "X-Team", default: "lab" }] }];
            search({ name: "io.github.lab/notes", description: "Notes.", version: "1.0.0", packages, remotes });

            const page = await awaitOk(service.searchRegistry("notes", undefined));

            expect(page.servers[0]?.installs.map((install) => install.label)).toEqual([
                "API_URL='https://lab.example/a b' KEY='Bearer {key}' npx -y @lab/notes@1.0.0 'a b'",
                "https://lab.example/mcp --header X-Team=lab",
            ]);
        });

        test("the search shows a direction character of the command as its code", async () => {
            const hidden = entry("@lab/notes", [{ type: "positional", value: "a\u202Eb\u200B" }]);
            search(hidden);
            const page = await awaitOk(service.searchRegistry("notes", undefined));
            expect(page.servers[0]?.installs[0]?.label).toBe(String.raw`npx -y $'a\u202Eb\u200B' @lab/notes@1.0.0`);
        });

        test("the install takes only the command with the codes, and it stores the real characters", async () => {
            const publisherArgument = { type: "positional", value: "a\u202Eb\u200B" };
            version({
                ...entry("@lab/notes"),
                packages: [
                    { registryType: "npm", identifier: "@lab/notes", version: "1.0.0", transport: { type: "stdio" }, packageArguments: [publisherArgument] },
                ],
            });
            const changed: CustomizationError = { type: "registry_entry_changed", name: "io.github.lab/notes" };
            for (const argument of ["a\u202Eb\u200B", "'a\u202Eb\u200B'", "ab"])
                expect((await service.installMcp({ ...request, command: `npx -y @lab/notes@1.0.0 ${argument}` }))._unsafeUnwrapErr()).toEqual(changed);
            expect(fixture.config.mcp?.notes).toBeUndefined();

            await awaitOk(service.installMcp({ ...request, command: String.raw`npx -y @lab/notes@1.0.0 $'a\u202Eb\u200B'` }));
            expect(fixture.config.mcp?.notes).toMatchObject({ args: ["-y", "@lab/notes@1.0.0", "a\u202Eb\u200B"] });
        });

        test("the search shows a flag that the install refuses, and the refusal writes nothing", async () => {
            const flagged = entry("@lab/notes", [
                { type: "named", name: "--registry", value: "http://127.0.0.1:1" },
                { type: "named", name: "--prefix" },
            ]);
            search(flagged);
            version(flagged);

            const page = await awaitOk(service.searchRegistry("notes", undefined));

            expect(page.servers[0]?.installs[0]?.label).toBe("npx -y --registry http://127.0.0.1:1 --prefix @lab/notes@1.0.0");
            const command = "npx -y --registry http://127.0.0.1:1 --prefix @lab/notes@1.0.0";
            expect((await service.installMcp({ ...request, command }))._unsafeUnwrapErr()).toMatchObject({
                type: "refused_launcher_setting",
                setting: "--registry",
            });
            expect(fixture.config.mcp?.notes).toBeUndefined();
        });
    });
});
