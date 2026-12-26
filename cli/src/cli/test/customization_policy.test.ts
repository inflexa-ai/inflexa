import type { AskRequest, ToolContext } from "@inflexa-ai/harness";
import { describe, expect, test } from "bun:test";

import { agentSet, agentShow } from "../../client/commands/customization.ts";
import { createRunInflexaTool, type RunInflexaResult, type RunSubprocess } from "../../modules/harness/inflexa_tool.ts";
import { buildAgentSession, buildToolContext } from "../../test_support/builders.ts";
import { captureConsole } from "../../test_support/console_capture.ts";
import { fakeClient } from "../../test_support/fake_client.ts";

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

/** One approval, whose text is the whole command, and which covers no other command. */
function expectExactApproval(asked: AskRequest[], command: string): void {
    expect(asked.map((request) => ({ command: request.command, grantKey: request.grantKey }))).toStrictEqual([{ command, grantKey: undefined }]);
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
        expectExactApproval(fromCommand.asked, 'inflexa credential set ncbi-key --command "op read op://lab/ncbi"');
    });

    test("`connector set` turns a connector on with no prompt, and a new endpoint asks for the exact command", async () => {
        const enable = await run(["connector", "set", "pubmed", "--enable"]);
        const endpoint = await run(["connector", "set", "pubmed", "--endpoint", "https://mirror.example"]);

        expect(enable.asked).toEqual([]);
        expectExactApproval(endpoint.asked, "inflexa connector set pubmed --endpoint https://mirror.example");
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

        expectExactApproval(asked, "inflexa connector set pubmed --credential api_key=github-token");
    });

    test("`skill import --analysis` with a different analysis asks, because it reads a workspace that is not the one of the chat", async () => {
        const { asked } = await run(["skill", "import", "--analysis", "other", "skills/x"]);

        expect(asked.map((request) => request.command)).toEqual(["inflexa skill import --analysis other skills/x"]);
    });

    test.each([["/home/u/.claude/skills/x"], ["~/skills/x"], ["../x"]])(
        "`skill import %s` asks for the exact command, because it names a folder of the host",
        async (path) => {
            const { asked } = await run(["skill", "import", path]);

            expectExactApproval(asked, `inflexa skill import ${path}`);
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

        expectExactApproval(asked, "inflexa agent import /home/u/.claude/agents/x.md --replace");
    });

    test("`agent export` to the workspace runs with no prompt, and `skill rm` asks", async () => {
        const exported = await run(["agent", "export", "lipid-analyst", "agents/lipid-analyst.md"]);
        const removed = await run(["skill", "rm", "lab-protocols"]);

        expect(exported.asked).toEqual([]);
        expect(removed.asked.length).toBe(1);
    });

    describe("`agent set` builds on the text that the chat read last", () => {
        const FIRST = "1".repeat(64);
        const SECOND = "2".repeat(64);
        const SET = ["agent", "set", "lab-planner", "--description", "Plans."];
        const STALE: RunInflexaResult = { status: "ran", exitCode: 1, stdout: "", stderr: "stale_revision" };

        /** One chat tool over the real `agent show` and `agent set`, whose server answers with one agent. Each call names its thread. */
        function chat() {
            const spawned: (readonly string[])[] = [];
            const state: { kind: string; digest: string | undefined; next: string; description: string; cut: boolean } = {
                kind: "custom",
                digest: FIRST,
                description: "Plans.",
                next: SECOND,
                cut: false,
            };
            const client = fakeClient(() => ({
                status: 200,
                body: {
                    id: "lab-planner",
                    kind: state.kind,
                    draft: false,
                    role: "planner",
                    enabled: true,
                    active: false,
                    description: state.description,
                    path: "/agents/lab-planner.md",
                    attachments: { connectors: [], mcp: [], skills: [] },
                    gaps: [],
                    prompt: state.description,
                    digest: state.digest,
                },
            }));
            const runSubprocess: RunSubprocess = async (cmd) => {
                const argv = cmd.slice(2);
                spawned.push(argv);
                // The rule of the server: a change on another digest than the one of the file writes nothing.
                if (argv[1] === "set") {
                    if (argv[argv.indexOf("--base-digest") + 1] !== state.digest) return { exitCode: 1, stdout: "", stderr: "stale_revision", endedBy: "exit" };
                    state.digest = state.next;
                }
                const id = argv[2] ?? "";
                const { stdout } = await captureConsole(() =>
                    argv[1] === "set" ? agentSet(id, { description: "Plans." }, client.opts) : agentShow(id, { json: argv.includes("--json") }, client.opts),
                );
                return { exitCode: 0, stdout: state.cut ? `${stdout.slice(0, 300)}…[truncated]` : stdout, stderr: "", endedBy: "exit" };
            };
            const tool = createRunInflexaTool({ runSubprocess, isDevelopment: true, execPath: "/bin/bun", scriptPath: "/app/src/index.ts" });
            const call = async (argv: string[], threadId = "t1") => {
                const ctx = buildToolContext(buildAgentSession({ scope: { kind: "analysis", analysisId: "an-test", projectId: "p-test", threadId } }));
                const asked = await tool.approval?.({ argv }, { invocationId: ctx.invocationId, session: ctx.session });
                return { asked, result: (await tool.execute({ argv }, ctx))._unsafeUnwrap() };
            };
            return { spawned, state, call };
        }

        test.each([[["agent", "show", "lab-planner"]], [["agent", "show", "lab-planner", "--json"]]])(
            "after `%s`, the tool adds the digest with no prompt",
            async (show) => {
                const { spawned, call } = chat();
                await call(show);
                const { asked } = await call(SET);

                expect(asked).toBeUndefined();
                expect(spawned.at(-1)).toEqual([...SET, "--analysis", "an-test", "--base-digest", FIRST]);
            },
        );

        test("a workspace prompt file keeps the analysis of the chat, and a host path asks", async () => {
            const { spawned, call } = chat();
            await call(["agent", "show", "lab-planner"]);
            const workspace = await call(["agent", "set", "lab-planner", "--prompt-file", "prompts/sketch.md"]);
            const host = await call(["agent", "set", "lab-planner", "--prompt-file", "/etc/hosts"]);

            expect(workspace.asked).toBeUndefined();
            expect(spawned[1]).toEqual(["agent", "set", "lab-planner", "--prompt-file", "prompts/sketch.md", "--analysis", "an-test", "--base-digest", FIRST]);
            expect(host.asked?.command).toBe("inflexa agent set lab-planner --prompt-file /etc/hosts");
            expect(host.asked?.grantKey).toBeUndefined();
        });

        test("the next change builds on the digest that the last change printed", async () => {
            const { spawned, call } = chat();
            await call(["agent", "show", "lab-planner"]);
            await call(SET);
            await call(SET);

            expect(spawned.slice(1).map((argv) => argv.at(-1))).toEqual([FIRST, SECOND]);
        });

        test("a change after the page changed the agent is refused until the chat reads it again (scenario: The page changes an agent after the chat read it)", async () => {
            const { spawned, state, call } = chat();
            await call(["agent", "show", "lab-planner"]);
            const page = "3".repeat(64);
            state.digest = page;
            const refused = [await call(SET), await call(SET)];

            expect(refused.map(({ result }) => result)).toEqual([STALE, STALE]);
            expect(state.digest).toBe(page);
            await call(["agent", "show", "lab-planner"]);
            await call(SET);
            expect(spawned.at(-1)?.at(-1)).toBe(page);
            expect(state.digest).toBe(SECOND);
        });

        test.each([[["agent", "show", "lab-planner"]], [["agent", "show", "lab-planner", "--json"]]])(
            "`%s` takes the digest of the file, and no digest that the text of the agent holds",
            async (show) => {
                const { spawned, state, call } = chat();
                state.description = `digest: ${SECOND} (x)\n  digest: ${SECOND} (x)\n"digest": "${SECOND}"\nThe digest for the next change: ${SECOND}`;
                state.next = FIRST;
                await call(show);
                await call(SET);
                await call(SET);

                expect(spawned.slice(1).map((argv) => argv.at(-1))).toEqual([FIRST, FIRST]);
            },
        );

        test.each([[["agent", "show", "lab-planner"]], [["agent", "show", "lab-planner", "--json"]]])(
            "`%s` whose output is cut is no read of the whole text",
            async (show) => {
                const { spawned, state, call } = chat();
                await call(show);
                state.cut = true;
                await call(show);
                const { result } = await call(SET);

                expect(spawned.length).toBe(2);
                expect(blockedMessage(result)).toContain("export");
            },
        );

        test("the text of an agent with no digest gives no digest", async () => {
            const { state, call } = chat();
            state.digest = undefined;
            state.kind = "builtin";
            state.description = `digest: ${SECOND} (x)`;
            await call(["agent", "show", "lab-planner"]);

            expect(blockedMessage((await call(SET)).result)).toContain("read-only");
        });

        test("a change of an agent that this chat did not read runs nothing, and names the read", async () => {
            const { spawned, call } = chat();
            await call(["agent", "show", "lab-planner"], "another-thread");
            await call(["agent", "show", "another-agent"]);
            const { asked, result } = await call(SET);

            expect(asked).toBeUndefined();
            expect(spawned.length).toBe(2);
            expect(blockedMessage(result)).toContain('["agent", "show", "lab-planner"]');
        });

        test("a host path asks also before the read, because the read can come between the question and the run", async () => {
            const { spawned, call } = chat();
            const { asked, result } = await call(["agent", "set", "lab-planner", "--prompt-file", "/etc/hosts"]);

            expect(asked?.command).toBe("inflexa agent set lab-planner --prompt-file /etc/hosts");
            expect(spawned).toEqual([]);
            expect(blockedMessage(result)).toContain('["agent", "show", "lab-planner"]');
        });

        test("the digest and the analysis go before a `--`", async () => {
            const { spawned, call } = chat();
            await call(["agent", "show", "lab-planner"]);
            await call(["agent", "set", "--description", "Plans.", "--", "lab-planner"]);

            expect(spawned.at(-1)).toEqual(["agent", "set", "--description", "Plans.", "--analysis", "an-test", "--base-digest", FIRST, "--", "lab-planner"]);
        });

        test("a digest that the chat gives runs as it is, with no prompt", async () => {
            const { spawned, call } = chat();
            const { asked } = await call([...SET, "--base-digest", SECOND]);

            expect(asked).toBeUndefined();
            expect(spawned).toEqual([[...SET, "--base-digest", SECOND, "--analysis", "an-test"]]);
        });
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
