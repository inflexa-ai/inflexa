import type { AskRequest, ToolContext } from "@inflexa-ai/harness";
import { describe, expect, test } from "bun:test";

import { createRunInflexaTool, type RunInflexaResult, type RunSubprocess } from "../../modules/harness/inflexa_tool.ts";
import { buildAgentSession, buildToolContext } from "../../test_support/builders.ts";

// The agent policy of the customization commands, through the `run_inflexa` tool itself: the classifier reads the
// real registry, thus a command that the registry reclassifies changes the result here.

function makeCtx(): ToolContext {
    return buildToolContext(buildAgentSession({ scope: { kind: "analysis", analysisId: "an-test" } }));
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
    test("`credential set --env` runs with no prompt, and `--command` asks for the exact command", async () => {
        const fromEnv = await run(["credential", "set", "ncbi-key", "--env", "NCBI_API_KEY"]);
        const fromCommand = await run(["credential", "set", "ncbi-key", "--command", "op read op://lab/ncbi"]);

        expect(fromEnv.asked).toEqual([]);
        expect(fromEnv.spawned.length).toBe(1);
        expect(fromCommand.asked.map((request) => request.grantKey)).toEqual([undefined]);
    });

    test("`connector set` turns a connector on with no prompt, and a new endpoint asks for the exact command", async () => {
        const enable = await run(["connector", "set", "pubmed", "--enable"]);
        const endpoint = await run(["connector", "set", "pubmed", "--endpoint", "https://mirror.example"]);

        expect(enable.asked).toEqual([]);
        expect(endpoint.asked.map((request) => request.grantKey)).toEqual([undefined]);
    });

    test.each([["auth"], ["logout"]])("`mcp %s` is refused with the reason that it needs a person at a browser", async (verb) => {
        const { asked, spawned, result } = await run(["mcp", verb, "remote"]);

        expect(asked).toEqual([]);
        expect(spawned).toEqual([]);
        expect(blockedMessage(result)).toContain("a person at a browser");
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

        expect(asked.map((request) => request.grantKey)).toEqual([undefined]);
    });

    test("`agent export` to the workspace runs with no prompt, and the tool adds the analysis of the chat", async () => {
        const { asked, spawned } = await run(["agent", "export", "lipid-analyst", "agents/lipid-analyst.md"]);

        expect(asked).toEqual([]);
        expect(spawned).toEqual([["/bin/bun", "/app/src/index.ts", "agent", "export", "lipid-analyst", "agents/lipid-analyst.md", "--analysis", "an-test"]]);
    });

    test.each([["/home/u/agents/x.md"], ["~/agents/x.md"], ["../x.md"]])(
        "`agent export lipid-analyst %s` asks for the exact command, because it names a folder of the host",
        async (path) => {
            const { asked } = await run(["agent", "export", "lipid-analyst", path]);

            expect(asked.map((request) => request.grantKey)).toEqual([undefined]);
        },
    );

    test("`skill export` to the workspace runs with no prompt", async () => {
        const { asked } = await run(["skill", "export", "single-cell", "skills/single-cell"]);

        expect(asked).toEqual([]);
    });

    test.each([
        [["agent", "clone", "inflexa", "inflexa-sketch", "--use"]],
        [["agent", "set", "inflexa-sketch", "--prompt-file", "prompts/sketch.md"]],
        [["agent", "use", "inflexa-sketch"]],
        [["agent", "import", "agents/x.md", "--replace"]],
        [["agent", "enable", "lipid-analyst"]],
        [["agent", "disable", "lipid-analyst"]],
        [["agent", "attach", "analyst", "skill", "lab-protocols"]],
        [["agent", "detach", "analyst", "skill", "single-cell", "spatial-omics"]],
        [["agent", "rm", "lipid-analyst"]],
        [["skill", "import", "skills/lipidomics-lcms"]],
        [["skill", "rm", "lab-protocols"]],
        [["template", "import", "templates/qc"]],
        [["template", "rm", "qc"]],
        [["mcp", "add", "lims", "--", "lims-mcp"]],
        [["mcp", "import", "/home/u/.claude.json", "lims"]],
        [["mcp", "install", "lims"]],
        [["mcp", "enable", "lims"]],
        [["mcp", "disable", "lims"]],
        [["mcp", "rm", "lims", "notes"]],
    ])("`%p` is refused with the names of the customization tools", async (argv) => {
        const { asked, spawned, result } = await run(argv);

        expect(asked).toEqual([]);
        expect(spawned).toEqual([]);
        expect(blockedMessage(result)).toContain("write_customization, import_customization, publish_customization, remove_customization, and change_setup");
    });

    test("`agent ls --json` runs with no prompt", async () => {
        const { asked, spawned } = await run(["agent", "ls", "--json"]);

        expect(asked).toEqual([]);
        expect(spawned).toEqual([["/bin/bun", "/app/src/index.ts", "agent", "ls", "--json"]]);
    });
});
