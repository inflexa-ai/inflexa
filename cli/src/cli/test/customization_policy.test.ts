import type { AskRequest, ToolContext } from "@inflexa-ai/harness";
import { describe, expect, test } from "bun:test";

import { createRunInflexaTool, type RunInflexaResult, type RunSubprocess } from "../../modules/harness/inflexa_tool.ts";
import { buildAgentSession, buildToolContext } from "../../test_support/builders.ts";

// The agent policy of the customization commands, through the `run_inflexa` tool itself: the classifier reads the
// real registry, thus a command that the registry reclassifies changes the result here.

function makeCtx(): ToolContext {
    return buildToolContext(buildAgentSession({ scope: { kind: "analysis", analysisId: "an-test", projectId: "p-test" } }));
}

/** Run one call as the loop does: the approval hook first, then `execute`. Each approval is granted and recorded. */
async function run(
    argv: string[],
    analysisIdOf: (ref: string) => string | undefined = () => undefined,
): Promise<{ readonly asked: AskRequest[]; readonly spawned: (readonly string[])[]; readonly result: RunInflexaResult }> {
    const spawned: (readonly string[])[] = [];
    const runSubprocess: RunSubprocess = (cmd) => {
        spawned.push(cmd);
        return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", endedBy: "exit" });
    };
    const tool = createRunInflexaTool({ runSubprocess, isDevelopment: true, execPath: "/bin/bun", scriptPath: "/app/src/index.ts", analysisIdOf });
    const ctx = makeCtx();
    const asked: AskRequest[] = [];
    const request = await tool.approval?.({ argv }, { invocationId: ctx.invocationId, session: ctx.session });
    if (request !== undefined) asked.push(request);
    const result = (await tool.execute({ argv }, ctx))._unsafeUnwrap();
    return { asked, spawned, result };
}

/** The message of a refusal, or a marker that names the status when the call was not refused. */
function blockedMessage(result: RunInflexaResult): string {
    return result.status === "blocked" ? result.message : `not blocked: ${result.status}`;
}

describe("run_inflexa — the customization commands", () => {
    test("`mcp add` asks, and its approval grants only the exact command, because the host runs what the entry names", async () => {
        const { asked, spawned } = await run(["mcp", "add", "lims", "--", "lims-mcp"]);

        expect(asked.length).toBe(1);
        expect(asked[0]?.command).toBe("inflexa mcp add lims -- lims-mcp");
        expect(asked[0]?.grantKey).toBeUndefined();
        expect(spawned.length).toBe(1);
    });

    test("`credential set --env` runs with no prompt, and `--command` asks for the exact command", async () => {
        const fromEnv = await run(["credential", "set", "ncbi-key", "--env", "NCBI_API_KEY"]);
        const fromCommand = await run(["credential", "set", "ncbi-key", "--command", "op read op://lab/ncbi"]);

        expect(fromEnv.asked).toEqual([]);
        expect(fromEnv.spawned.length).toBe(1);
        expect(fromCommand.asked.map((request) => request.grantKey)).toStrictEqual([undefined]);
    });

    test("`connector set` turns a connector on with no prompt, and a new endpoint asks for the exact command", async () => {
        const enable = await run(["connector", "set", "pubmed", "--enable"]);
        const endpoint = await run(["connector", "set", "pubmed", "--endpoint", "https://mirror.example"]);

        expect(enable.asked).toEqual([]);
        expect(endpoint.asked.map((request) => request.grantKey)).toStrictEqual([undefined]);
    });

    test.each([["auth"], ["logout"]])("`mcp %s` is refused with the reason that it needs a person at a browser", async (verb) => {
        const { asked, spawned, result } = await run(["mcp", verb, "remote"]);

        expect(asked).toEqual([]);
        expect(spawned).toEqual([]);
        expect(blockedMessage(result)).toContain("a person at a browser");
    });

    test("`agent attach` runs with no prompt, because it changes only the state of Inflexa", async () => {
        const { asked, spawned } = await run(["agent", "attach", "analyst", "skill", "lab-protocols"]);

        expect(asked).toEqual([]);
        expect(spawned.length).toBe(1);
    });

    test("`agent detach` with many skills is one call with no prompt", async () => {
        const { asked, spawned } = await run(["agent", "detach", "analyst", "skill", "single-cell", "spatial-omics", "proteomics"]);

        expect(asked).toEqual([]);
        expect(spawned).toEqual([["/bin/bun", "/app/src/index.ts", "agent", "detach", "analyst", "skill", "single-cell", "spatial-omics", "proteomics"]]);
    });

    test("`mcp rm` with many servers asks one time for the whole command", async () => {
        const { asked, spawned } = await run(["mcp", "rm", "lims", "notes"]);

        expect(asked.map((request) => request.command)).toEqual(["inflexa mcp rm lims notes"]);
        expect(spawned.length).toBe(1);
    });

    test("`agent rm` asks, and an approval can cover each later removal", async () => {
        const { asked } = await run(["agent", "rm", "lipid-analyst"]);

        expect(asked.map((request) => request.grantKey)).toEqual(["inflexa agent rm"]);
    });

    test("`skill import` of a relative path runs with no prompt, and the tool adds the analysis of the chat", async () => {
        const { asked, spawned } = await run(["skill", "import", "skills/lipidomics-lcms"]);

        expect(asked).toEqual([]);
        expect(spawned).toEqual([["/bin/bun", "/app/src/index.ts", "skill", "import", "skills/lipidomics-lcms", "--analysis", "an-test"]]);
    });

    test("`skill import --analysis` with the analysis of the chat runs with no prompt, as the argv gives it", async () => {
        const { asked, spawned } = await run(["skill", "import", "--analysis", "an-test", "skills/lipidomics-lcms"]);

        expect(asked).toEqual([]);
        expect(spawned).toEqual([["/bin/bun", "/app/src/index.ts", "skill", "import", "--analysis", "an-test", "skills/lipidomics-lcms"]]);
    });

    test("the name of the analysis of the chat counts as its own analysis", async () => {
        const { asked } = await run(["usage", "steps", "--analysis", "lipids", "--run", "r1"], (ref) => (ref === "lipids" ? "an-test" : undefined));

        expect(asked).toEqual([]);
    });

    test.each([[["store", "link", "lipidr", "--analysis", "other"]], [["store", "add", "lipidr", "--analysis", "other"]]])(
        "`%s` is refused, because a chat changes only its own analysis",
        async (argv) => {
            const { asked, spawned, result } = await run(argv);

            expect(asked).toEqual([]);
            expect(spawned).toEqual([]);
            expect(blockedMessage(result)).toContain("only its own analysis");
        },
    );

    test("`store link --analysis` with the analysis of the chat runs with no prompt", async () => {
        const { asked, spawned } = await run(["store", "link", "lipidr", "--analysis", "an-test"]);

        expect(asked).toEqual([]);
        expect(spawned.length).toBe(1);
    });

    test("`connector set --credential` asks for the exact command, because it sends a secret to a connector", async () => {
        const { asked } = await run(["connector", "set", "pubmed", "--credential", "api_key=github-token"]);

        expect(asked.map((request) => request.grantKey)).toStrictEqual([undefined]);
    });

    test("`skill import --analysis` with a different analysis asks, because it reads a workspace that is not the one of the chat", async () => {
        const { asked } = await run(["skill", "import", "--analysis", "other", "skills/x"]);

        expect(asked.map((request) => request.command)).toEqual(["inflexa skill import --analysis other skills/x"]);
    });

    test.each([["/home/u/.claude/skills/x"], ["~/skills/x"], ["../x"]])(
        "`skill import %s` asks for the exact command, because it names a folder of the host",
        async (path) => {
            const { asked } = await run(["skill", "import", path]);

            expect(asked.map((request) => request.grantKey)).toStrictEqual([undefined]);
        },
    );

    test("`skill import --replace` and `agent import --replace` of a workspace path run with no prompt, because each keeps the replaced version", async () => {
        const skill = await run(["skill", "import", "skills/x", "--replace"]);
        const agent = await run(["agent", "import", "agents/x.md", "--replace"]);

        expect(skill.asked).toEqual([]);
        expect(agent.asked).toEqual([]);
    });

    test("`agent import --replace` of a host path asks for the exact command", async () => {
        const { asked } = await run(["agent", "import", "/home/u/.claude/agents/x.md", "--replace"]);

        expect(asked.map((request) => request.grantKey)).toStrictEqual([undefined]);
    });

    test("`agent export` to the workspace runs with no prompt, and `skill rm` asks", async () => {
        const exported = await run(["agent", "export", "lipid-analyst", "agents/lipid-analyst.md"]);
        const removed = await run(["skill", "rm", "lab-protocols"]);

        expect(exported.asked).toEqual([]);
        expect(removed.asked.length).toBe(1);
    });

    test("`agent set --prompt-file` of a workspace path runs with no prompt, and a host path asks", async () => {
        const workspace = await run(["agent", "set", "inflexa-sketch", "--prompt-file", "prompts/sketch.md"]);
        const host = await run(["agent", "set", "inflexa-sketch", "--prompt-file", "/etc/hosts"]);

        expect(workspace.asked).toEqual([]);
        expect(workspace.spawned).toEqual([
            ["/bin/bun", "/app/src/index.ts", "agent", "set", "inflexa-sketch", "--prompt-file", "prompts/sketch.md", "--analysis", "an-test"],
        ]);
        expect(host.asked.map((request) => request.grantKey)).toStrictEqual([undefined]);
    });

    test("`agent set --base-digest` asks for the exact command", async () => {
        const { asked } = await run(["agent", "set", "inflexa-sketch", "--prompt-file", "prompts/sketch.md", "--base-digest", "0f3a"]);

        expect(asked.map((request) => request.command)).toEqual(["inflexa agent set inflexa-sketch --prompt-file prompts/sketch.md --base-digest 0f3a"]);
        expect(asked.map((request) => request.grantKey)).toStrictEqual([undefined]);
    });

    test("`skill export` to the workspace runs with no prompt, and `agent clone --use` too", async () => {
        const exported = await run(["skill", "export", "single-cell", "skills/single-cell"]);
        const cloned = await run(["agent", "clone", "inflexa", "inflexa-sketch", "--use"]);

        expect(exported.asked).toEqual([]);
        expect(cloned.asked).toEqual([]);
    });

    test("`agent ls --json` runs with no prompt", async () => {
        const { asked, spawned } = await run(["agent", "ls", "--json"]);

        expect(asked).toEqual([]);
        expect(spawned).toEqual([["/bin/bun", "/app/src/index.ts", "agent", "ls", "--json"]]);
    });
});
