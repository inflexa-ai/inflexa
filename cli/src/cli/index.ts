import { Command, Help, Option, type ParseOptionsResult } from "commander";

import pkg from "../../package.json";
import {
    CATALOG_TRANSFER_FLAG,
    CLIENT_START_FLAG,
    IMAGE_TRANSFER_FLAG,
    SERVE_AFTER_PID_FLAG,
    SERVE_AFTER_START_FLAG,
    SERVE_DETACHED_CHILD_FLAG,
    STORE_FLUSH_FLAG,
} from "../lib/child_flags.ts";
import { browserEnvDoc, devCommandsEnabled, embeddingEnvDoc, env, envDoc, knowledgeEnvDoc, modelConnectionEnvDoc, updateEnvDoc } from "../lib/env.ts";
import { present } from "../lib/present.ts";
import { keysOf } from "../lib/types.ts";
// Type-only, so the registry keeps its lazy-import discipline: nothing of the setup module loads until
// the action runs. It is the shape of `setup`'s answer flags — see the batch options declared below.
import type { SetupAnswerFlags } from "../modules/infra/setup_answers.ts";
import type { AnalysisView } from "../api/analyses.ts";
import { registerAction, terminalUiRegisterOpts } from "./agent_policy.ts";

/**
 * The Paths/Environment tables that `inflexa help env` prints. Built from `envDoc`
 * — the single source of truth for documented paths/vars — so adding an entry
 * there surfaces it here automatically.
 */
function renderEnvHelp(): string {
    const pathRows: string[][] = [];
    const varRows: string[][] = [];
    // A path's base directory is overridable by a single env var; collect the
    // labels each base var covers so the override is documented once, naming
    // every path it moves.
    const baseVarLabels = new Map<string, string[]>();

    for (const key of keysOf(envDoc)) {
        const doc = envDoc[key];
        if (doc.kind === "path") {
            pathRows.push([doc.label, env[key] ?? "", doc.description]);
            baseVarLabels.set(doc.baseVar, [...(baseVarLabels.get(doc.baseVar) ?? []), doc.label]);
        } else {
            varRows.push([doc.name, doc.description]);
        }
    }
    // The direct-connection and embedding secret vars are not `env`-field-backed (their resolvers read them
    // on demand), so they live in their own doc lists; render them among the other var rows.
    for (const doc of [...modelConnectionEnvDoc, ...embeddingEnvDoc, ...knowledgeEnvDoc, ...updateEnvDoc, ...browserEnvDoc]) {
        varRows.push([doc.name, doc.description]);
    }
    for (const [name, labels] of baseVarLabels) {
        varRows.push([name, `overrides the base directory for: ${labels.join(", ")}`]);
    }

    const table = (rows: string[][]): string => {
        const widths: number[] = [];
        for (const row of rows) {
            for (const [i, cell] of row.entries()) widths[i] = Math.max(widths[i] ?? 0, cell.length);
        }
        return rows
            .map((row) => "  " + row.map((cell, i) => (i < row.length - 1 ? cell.padEnd(present(widths[i], "the width of a help column")) : cell)).join("  "))
            .join("\n");
    };

    return `\nPaths:\n${table(pathRows)}\n\nEnvironment:\n${table(varRows)}`;
}

/**
 * The root of the registry. With positional options off, the root parse takes each option that the root
 * declares at any place on the line, before a subcommand parses. The boolean `--version` of `.version()`
 * prints the CLI version and exits there, so a subcommand that declares its own `--version <value>`
 * (`store add`) never runs. `enablePositionalOptions()` would end the capture, but it also refuses a root
 * flag after a subcommand that does not declare it (see `hydrateFromAncestors` in `agent_policy.ts`).
 *
 * The override gives that flag to its command before the root parse: after the word of a command that
 * declares a `--version` with a required value, each `--version <v>` becomes `--version=<v>`. The root
 * takes the `=` form only for an option with a value, so Commander passes it to the subcommand. Each
 * other `--version`, and `-V`, stays with the root. Subcommands are plain `Command`s (`createCommand`),
 * so only the root parse joins.
 */
class RootCommand extends Command {
    override parseOptions(argv: string[]): ParseOptionsResult {
        return super.parseOptions(joinOwnVersionValues(this, argv));
    }
}

/**
 * `argv` with each `--version <v>` of a command that declares its own `--version <value>` joined as
 * `--version=<v>`. The walk descends the command words as Commander dispatches them, and it skips the value
 * of each option of the chain, so a value never counts as a command word or as the flag. Below the root, the
 * outermost command of the chain that declares the flag owns it, because each level parses greedily, the
 * outermost first. A trailing `--version` with no value fails as Commander fails a missing option argument.
 */
function joinOwnVersionValues(root: Command, argv: readonly string[]): string[] {
    const joined: string[] = [];
    const chain: Command[] = [root];
    let command: Command = root;
    let operandSeen = false;
    for (let i = 0; i < argv.length; i++) {
        const arg = present(argv[i], "an argument of the command line");
        if (arg === "--") {
            joined.push(...argv.slice(i));
            break;
        }
        const next = argv[i + 1];
        if (arg === "--version") {
            const owned = chain
                .slice(1)
                .flatMap((owner) => owner.options.filter((option) => option.long === "--version" && option.required).map((option) => ({ owner, option })))[0];
            if (owned !== undefined) {
                if (next === undefined)
                    return owned.owner.error(`error: option '${owned.option.flags}' argument missing`, { code: "commander.optionMissingArgument" });
                joined.push(`--version=${next}`);
                i++;
                continue;
            }
        }
        joined.push(arg);
        if (arg.length > 1 && arg.startsWith("-")) {
            const option = chain.flatMap((member) => member.options).find((candidate) => candidate.long === arg || candidate.short === arg);
            const nextIsOption = next !== undefined && next.length > 1 && next.startsWith("-");
            if (next !== undefined && option !== undefined && (option.required || (option.optional && !nextIsOption))) {
                joined.push(next);
                i++;
            }
            continue;
        }
        if (!operandSeen) {
            const sub = command.commands.find((candidate) => candidate.name() === arg || candidate.aliases().includes(arg));
            if (sub !== undefined) {
                command = sub;
                chain.push(sub);
                continue;
            }
        }
        operandSeen = true;
    }
    return joined;
}

/**
 * Builds a fresh commander root — name/description/version, `exitOverride`, and
 * every command with its lazy-imported action — and returns it. A factory rather
 * than a module singleton so the whole tree can be constructed more than once: a
 * caller can build a throwaway instance to parse argv on the side (e.g. a dry
 * pass that classifies how arguments resolve) without disturbing the shared `cli`
 * root the entry point drives. Dev-channel commands are gated at build time by
 * `devCommandsEnabled()`, so each instance reflects the channel in force when it
 * was built.
 */
/** The groups of the root help, in the order of the help, with the top-level commands of each. A test fails for a command in no group. */
const HELP_GROUPS: readonly (readonly [heading: string, commands: readonly string[]])[] = [
    ["Analyses:", ["new", "ls", "resume", "open", "status", "usage", "source", "run", "chat", "analysis", "project"]],
    ["Agents:", ["agent", "skill", "template", "connector", "credential", "mcp"]],
    ["Data:", ["geo", "refs"]],
    ["Provenance:", ["prov", "repair", "relocate", "prune"]],
    ["Server:", ["gui", "server", "up", "down"]],
    ["Setup:", ["config", "setup", "auth", "upgrade", "sandbox", "store", "sbom", "help"]],
];

export function buildProgram(): Command {
    const cli = new RootCommand();

    cli.name(pkg.name).description("Launch the interactive TUI (default), or run one of the commands below.").version(pkg.version);

    // Commander exits via process.exit() for --help/--version/parse errors. That
    // abrupt exit races pino's async log destination, whose on-exit flush throws
    // "sonic boom is not ready yet" when the log file's fd has not opened yet. Make
    // Commander throw a CommanderError instead; src/index.ts catches it and drains
    // through the normal beforeExit -> shutdown() path, which flushes logs and
    // telemetry cleanly. Set before the subcommands so they inherit the behavior.
    cli.exitOverride();

    // Default command: bare `inflexa` resolves the analysis context for the current directory
    // (cwd's anchor → its analyses) and opens/pick/starts a chat, per the data model's central
    // "cd to the data, run inflexa, chat" flow. `--analysis`/`--project` override cwd resolution.
    // Commander runs this action when no registered subcommand matches.
    //
    // TUI-launcher family (root, `config`, `new`, `resume`, dev `chat`): these exist only to open
    // an interactive terminal UI, which cannot function as a captured subprocess (stdin ignored,
    // stdout/stderr piped — no terminal to drive). Each is `blocked`, so `run_inflexa` refuses it
    // before prompting rather than burning the user's approval on an immediate error. For this
    // family the policy is the courtesy layer, not the safety boundary — the TTY guard
    // (`requireInteractiveTerminal`, lib/cli.ts) is the structural backstop. `terminalUiRegisterOpts`
    // runs it before the server check, thus a refused launch starts no server.
    registerAction(
        cli.option("--analysis <id|name>", "Operate on a specific analysis").option("--project <name>", "Scope to a project"),
        "instance",
        // The root action fires for flag-only invocations too (`--analysis x`), so the reason must
        // not say "bare" — the agent may have passed flags.
        {
            kind: "blocked",
            reason:
                "`inflexa` without a subcommand (with or without flags like --analysis) opens the interactive chat UI, " +
                "which cannot run as a captured subprocess. It is not available to you.",
        },
        async (options: { analysis?: string; project?: string }) => {
            const { launchDefault } = await import("../tui/app.launch.tsx");
            await launchDefault({ analysis: options.analysis, project: options.project });
        },
        terminalUiRegisterOpts("inflexa"),
    );

    registerAction(
        cli.command("config").description("View and change settings"),
        "instance",
        {
            kind: "blocked",
            reason: "`inflexa config` opens the interactive settings UI, which cannot run as a captured subprocess. It is not available to you.",
        },
        async () => {
            const { launchConfig } = await import("../tui/app_config.tsx");
            await launchConfig();
        },
        terminalUiRegisterOpts("inflexa config"),
    );

    // Analysis lifecycle: the primary entity. `new`/`resume` open a chat (TUI layer); `ls`/
    // `status`/`open` are read-only text commands (module layer).
    registerAction(
        cli
            .command("new")
            .description("Create an analysis anchored at the current directory and open its chat")
            .argument("[name]", "Analysis name (prompted when omitted)")
            .argument("[paths...]", "Files or folders to attach as sources of the project")
            .option("--project <name>", "Make the analysis in this project, not in the project of the folder"),
        "instance",
        // A TUI launcher that creates the analysis during target resolution (before its first
        // frame), so it must be refused before any state exists — hence blocked, not prompted.
        {
            kind: "blocked",
            reason:
                "`inflexa new` creates an analysis and opens its interactive chat UI, which cannot run as a captured subprocess. " +
                "It is not available to you — ask the user to run it themselves.",
        },
        async (name: string | undefined, paths: string[] | undefined, options: { project?: string }) => {
            const { launchNew } = await import("../tui/app.launch.tsx");
            await launchNew({ name, paths: paths ?? [], project: options.project });
        },
        terminalUiRegisterOpts("inflexa new"),
    );

    // Read-only analysis lister: the cached anchor path, no reconciliation side effects (`GET /api/v1/analyses`).
    registerAction(
        cli.command("ls").description("List recent analyses").option("--project <name>", "Only analyses in this project"),
        "instance",
        { kind: "auto", safeFlags: ["project"] },
        async (options: { project?: string }) => {
            const { analysisLs } = await import("../client/commands/analyses.ts");
            await analysisLs({ project: options.project });
        },
    );

    registerAction(
        cli.command("resume").description("Reopen an analysis's chat by id or name").argument("<idOrName>", "Analysis to reopen, by id or name"),
        "instance",
        {
            kind: "blocked",
            reason:
                "`inflexa resume` opens an analysis's interactive chat UI, which cannot run as a captured subprocess. " +
                "It is not available to you — ask the user to run it themselves.",
        },
        async (idOrName: string) => {
            const { launchResume } = await import("../tui/app.launch.tsx");
            await launchResume(idOrName);
        },
        terminalUiRegisterOpts("inflexa resume"),
    );

    // Stays `approval` (not `auto`): `open` launches the OS file browser — an external effect, not a read.
    registerAction(
        cli
            .command("open")
            .description("Show an analysis's workspace (run artifacts, reports, provenance) in the file browser, and list the sources of its project")
            .argument("<idOrName>", "Analysis whose workspace to open, by id or name"),
        "instance",
        { kind: "approval" },
        async (idOrName: string) => {
            const { analysisOpen } = await import("../client/commands/analyses.ts");
            await analysisOpen(idOrName);
        },
    );

    registerAction(
        cli.command("gui").description("Open the web page of the local server in the browser, signed in with a one-time link"),
        "instance",
        {
            kind: "blocked",
            reason:
                "`inflexa gui` signs a browser in to the local server: it makes a one-time credential and opens the browser of the user. " +
                "Only a person can run it. It is not available to you — ask the user to run it themselves.",
        },
        async () => {
            const { gui } = await import("../client/commands/gui.ts");
            await gui();
        },
    );

    // Stays `approval` (not `auto`): the resolve route resolves anchors with the default `touch: true`,
    // which writes a `last_seen` heartbeat and can self-heal a cached path (anchor.ts `resolveAnchor`) —
    // an agent auto-running `status` would make that heartbeat measure agent I/O, not folder liveness.
    registerAction(
        cli
            .command("status")
            .description("Print what `inflexa` resolves to right now (loud context)")
            .option("--analysis <id|name>", "Resolve a specific analysis")
            .option("--project <name>", "Scope to a project"),
        "instance",
        { kind: "approval" },
        async (options: { analysis?: string; project?: string }) => {
            const { analysisStatus } = await import("../client/commands/analyses.ts");
            await analysisStatus({ analysis: options.analysis, project: options.project });
        },
    );

    // Read-only local report over the LLM usage ledger — no harness runtime, no Postgres, no network:
    // the ledger is CLI-owned SQLite precisely so a report about tokens already spent works with the
    // durable engine cold. `--analysis` only selects WHICH analysis to report on, so every value it
    // can carry leaves the command read-only, and it is safe-listed on that basis (design Decision 8).
    const usage = cli.command("usage").description("Report an analysis's recorded LLM token usage, by served model and by agent");

    // The analysis of a usage command resolves through the server (`POST /api/v1/analyses/resolve`).
    // `touch: false` — a report is not a sighting, and these commands are `auto`, thus an agent can run
    // them unprompted.
    async function usageAnalysis(ref: string | undefined): Promise<AnalysisView> {
        const { resolveSingleAnalysisOrFail } = await import("../client/commands/analyses.ts");
        return resolveSingleAnalysisOrFail({ analysis: ref }, "No analysis here. Run `inflexa` to start or open one, then ask what it has consumed.", {
            touch: false,
        });
    }

    registerAction(
        usage.option("--analysis <id|name>", "Operate on a specific analysis"),
        "instance",
        { kind: "auto", safeFlags: ["analysis"] },
        async (options: { analysis?: string }) => {
            const { usageReport } = await import("../client/commands/usage.ts");
            await usageReport(await usageAnalysis(options.analysis));
        },
    );

    // The where-it-ran grains: subcommands, not flags on the report above. Each is read-only over the
    // same local ledger — no runtime, no Postgres, no network — and each is classified on its own, so
    // a grain added later cannot widen a sibling's allowlist. `--analysis` and `--run` only SELECT what
    // to report on, so every value either can carry leaves the command read-only.
    registerAction(
        usage
            .command("sessions")
            .description("Report what each of the analysis's conversations consumed")
            .option("--analysis <id|name>", "Operate on a specific analysis"),
        "instance",
        { kind: "auto", safeFlags: ["analysis"] },
        async (options: { analysis?: string }) => {
            const { usageSessions } = await import("../client/commands/usage.ts");
            await usageSessions(await usageAnalysis(options.analysis));
        },
    );

    registerAction(
        usage.command("runs").description("Report what each of the analysis's runs consumed").option("--analysis <id|name>", "Operate on a specific analysis"),
        "instance",
        { kind: "auto", safeFlags: ["analysis"] },
        async (options: { analysis?: string }) => {
            const { usageRuns } = await import("../client/commands/usage.ts");
            await usageRuns(await usageAnalysis(options.analysis));
        },
    );

    registerAction(
        usage
            .command("steps")
            .description("Report what each step of one run consumed")
            .requiredOption("--run <id>", "The run to report on, by id or by a trailing abbreviation of one")
            .option("--analysis <id|name>", "Operate on a specific analysis"),
        "instance",
        { kind: "auto", safeFlags: ["analysis", "run"] },
        async (options: { run: string; analysis?: string }) => {
            const { usageSteps } = await import("../client/commands/usage.ts");
            await usageSteps(await usageAnalysis(options.analysis), options.run);
        },
    );

    const source = cli.command("source").description("Manage the Local files of a project: the folders and files that its analyses read");

    // Read-only listing of the sources. `--project` only selects WHICH project to list, and `--json` only shapes the
    // output, so both leave the command read-only and are safe-listed.
    registerAction(
        source
            .command("ls")
            .description("List the items of the Local files of the project, with the entry and the state of each")
            .option("--project <id|name>", "The project (default: the project of the nearest folder with an analysis)")
            .option("--json", "Print the list as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["project", "json"] },
        async (options: { project?: string; json?: boolean }) => {
            const { sourceLs } = await import("../client/commands/sources.ts");
            await sourceLs(options);
        },
    );

    // `blocked` for the agent, not `approval`: during a chat the agent adds with its `manage_sources` tool,
    // whose approval shows the real path and the copy warning. This subcommand is the terminal surface of a person.
    registerAction(
        source
            .command("add")
            .description("Add folders or files to the Local files of the project")
            .argument("<paths...>", "Folders or files to add")
            .option("--project <id|name>", "The project (default: the project of the nearest folder with an analysis)"),
        "instance",
        {
            kind: "blocked",
            reason: "`inflexa source add` is the terminal surface for a person. During a chat, add an item with the `manage_sources` tool instead.",
        },
        async (paths: string[], options: { project?: string }) => {
            const { sourceAdd } = await import("../client/commands/sources.ts");
            await sourceAdd(paths, options);
        },
    );

    // `blocked`: a remove changes what each analysis of the project reads, thus only a person removes an item.
    registerAction(
        source
            .command("rm")
            .description("Remove an item from the Local files of the project")
            .argument("<path|entry>", "The item to remove: its entry, its stored path, or a path that resolves to it")
            .option("--project <id|name>", "The project (default: the project of the nearest folder with an analysis)"),
        "instance",
        {
            kind: "blocked",
            reason: "`inflexa source rm` removes an item from each analysis of the project. Only the user removes an item. Ask the user to run it themselves.",
        },
        async (path: string, options: { project?: string }) => {
            const { sourceRm } = await import("../client/commands/sources.ts");
            await sourceRm(path, options);
        },
    );

    // `approval`: a refresh writes staged files that each analysis of the project reads, and it can start a profile.
    registerAction(
        source
            .command("refresh")
            .description("Stage the changes of the Local files now, and start their profile again when it failed")
            .option("--project <id|name>", "The project (default: the project of the nearest folder with an analysis)"),
        "instance",
        { kind: "approval" },
        async (options: { project?: string }) => {
            const { sourceRefresh } = await import("../client/commands/sources.ts");
            await sourceRefresh(options);
        },
    );

    // Dev/E2E command surface — `profile`, `run`, and `chat` boot the embedded harness runtime and
    // exist to exercise the loop headlessly; the product conversation surface is the TUI chat. They
    // register ONLY in the dev channel, so a release binary's commands are the product alone: the gate
    // is at registration — an absent command is not in --help and invoking it fails non-zero as an
    // unrecognized argument — never a runtime refusal inside a registered command. `INFLEXA_DEV=1`
    // re-enables them on a shipped binary. See the dev-commands spec and env.ts's `devCommandsEnabled`.
    if (devCommandsEnabled()) {
        // The analysis of a dev client command resolves through the server (`POST /api/v1/analyses/resolve`).
        // `touch: false` — a dev command is not a sighting of the folder.
        async function devAnalysis(ref: string | undefined, emptyHint: string): Promise<{ id: string; name: string }> {
            const { resolveSingleAnalysisOrFail } = await import("../client/commands/analyses.ts");
            return resolveSingleAnalysisOrFail({ analysis: ref }, emptyHint, { touch: false });
        }

        // The deliberate harness entry point: launches a full `executeAnalysis` run
        // from a validated plan file (boots the embedded runtime — no passive flow may).
        registerAction(
            cli
                .command("run")
                .description("Launch an analysis run from a validated plan file in the harness sandbox")
                .argument("[analysis]", "Analysis to operate on, by id or name (default: resolved from the current directory)")
                .option("--plan <file>", "Path to the JSON analysis plan to execute")
                .option("--status", "Show this analysis's run history instead of launching a run"),
            { kind: "instance", machineFlags: ["plan"] },
            { kind: "approval" },
            async (analysis: string | undefined, options: { plan?: string; status?: boolean }) => {
                if (options.status) {
                    const { runStatus } = await import("../client/commands/runs.ts");
                    await runStatus(await devAnalysis(analysis, "No analysis here. Run `inflexa` to start one, add a source, then `inflexa run`."));
                    return;
                }
                // oxlint-disable-next-line no-restricted-imports -- the registration gate is the one sanctioned crossing into dev/ (dev-commands spec), and `devCommandsEnabled()` keeps the lazy import out of a release build
                const { runAnalysis } = await import("../modules/harness/dev/run.ts");
                await runAnalysis({ analysis }, options.plan);
            },
        );

        // The conversational harness entry point: drives the conversation agent of the local
        // server in a stdout REPL, as a client of `POST {A}/chat` (a dev-channel surface — see
        // chat.ts's TODO(extend)). A TUI-launcher-family member (blocked): an interactive prompt
        // loop cannot run as a captured subprocess.
        registerAction(
            cli
                .command("chat")
                .description("Chat with the analysis agent (plan, execute, and inspect runs conversationally)")
                .argument("[analysis]", "Analysis to operate on, by id or name (default: resolved from the current directory)")
                .option("--thread <id>", "Resume an existing conversation thread"),
            "instance",
            {
                kind: "blocked",
                reason: "`inflexa chat` opens an interactive prompt loop, which cannot run as a captured subprocess. It is not available to you.",
            },
            async (analysis: string | undefined, options: { thread?: string }) => {
                // oxlint-disable-next-line no-restricted-imports -- the registration gate is the one sanctioned crossing into dev/ (dev-commands spec), and `devCommandsEnabled()` keeps the lazy import out of a release build
                const { runChat } = await import("../modules/harness/dev/chat.ts");
                await runChat({ analysis }, options.thread);
            },
        );
    }

    // The local server: it boots the harness runtime and serves each client over HTTP on 127.0.0.1. Each
    // `instance` command starts it in the background when none answers. The hidden `--run-detached` is the
    // detached child of `--detach`, and the hidden `--for-client` marks the `--detach` that a client starts.
    // The commands of the local server process.
    const server = cli.command("server").description("Start, inspect, and stop the local Inflexa server");

    registerAction(
        server
            .command("start")
            .description("Start the local server in the background, and return when it answers")
            .addOption(new Option(SERVE_DETACHED_CHILD_FLAG).hideHelp())
            .addOption(new Option(`${SERVE_AFTER_PID_FLAG} <pid>`).hideHelp().argParser((value) => Number(value)))
            .addOption(new Option(`${SERVE_AFTER_START_FLAG} <token>`).hideHelp())
            .addOption(new Option(CLIENT_START_FLAG).hideHelp()),
        "machine",
        {
            kind: "blocked",
            reason:
                "`inflexa server start` starts the local server, and this conversation runs inside that server, thus it runs already. " +
                "It is not available to you.",
        },
        async (options: { runDetached?: boolean; afterPid?: number; afterStart?: string }) => {
            const { DEFAULT_SERVE_DETACHED_OPTS, runServe, runServeDetached } = await import("../server/serve.ts");
            const afterPid = options.afterPid;
            if (afterPid !== undefined && !(Number.isSafeInteger(afterPid) && afterPid > 0)) {
                const { fail } = await import("../lib/cli.ts");
                fail(`${SERVE_AFTER_PID_FLAG} needs the pid of the server that the restart replaces, a positive integer.`);
            }
            if (afterPid === undefined && options.afterStart !== undefined) {
                const { fail } = await import("../lib/cli.ts");
                fail(`${SERVE_AFTER_START_FLAG} needs ${SERVE_AFTER_PID_FLAG}.`);
            }
            if (options.runDetached === true) await runServe(afterPid === undefined ? undefined : { pid: afterPid, start: options.afterStart ?? null });
            else await runServeDetached(DEFAULT_SERVE_DETACHED_OPTS);
        },
    );

    // Read-only: the discovery file, a probe, and the activity read. `--json` only shapes the output.
    registerAction(
        server
            .command("status")
            .description("Show if the local server runs, its pid, port, versions, phase, and active work")
            .option("--json", "Emit a machine-readable JSON document instead of prose"),
        "machine",
        { kind: "auto", safeFlags: ["json"] },
        async (options: { json?: boolean }) => {
            const { serverStatus } = await import("../client/commands/server.ts");
            await serverStatus({ json: options.json ?? false });
        },
    );

    registerAction(
        server
            .command("stop")
            .description("Stop the local server and wait for its exit; a run continues at the next start")
            .option("--drain", "Wait up to 60 s for the running chat turns before the stop aborts them"),
        "machine",
        {
            kind: "blocked",
            reason:
                "`inflexa server stop` stops the local server, and this conversation runs inside that server, thus the stop would end your own turn. " +
                "It is not available to you — ask the user to run it from their own shell.",
        },
        async (options: { drain?: boolean }) => {
            const { serverStop } = await import("../client/commands/server.ts");
            await serverStop({ mode: options.drain === true ? "drain" : "now" });
        },
    );

    registerAction(
        server
            .command("logs")
            .description("Print the path of the server log and its last lines")
            .option("--lines <n>", "How many of the last lines to print", "50")
            .option("--follow", "Keep printing the lines that the server appends (Ctrl+C stops)"),
        "machine",
        { kind: "approval" },
        async (options: { lines: string; follow?: boolean }) => {
            const { serverLogs } = await import("../client/commands/server.ts");
            await serverLogs({ lines: options.lines, follow: options.follow ?? false });
        },
    );

    // The child of a name search of the server: the walk runs in its own process, because a read that hangs in the kernel
    // holds a thread of the shared file pool of its process. Hidden, because only the server starts it.
    registerAction(
        server
            .command("walk", { hidden: true })
            .description("Walk a folder and stream its entries to stdout as binary records, for a search of the local server")
            .argument("<scope>", "The folder to walk")
            .option("--hidden", "Include the entries whose name starts with a dot")
            .option("--depth <n>", "Enter a folder only when its level below the scope is below this value")
            .option("--width <n>", "How many folder reads to keep in flight"),
        "standalone",
        {
            kind: "blocked",
            reason: "`inflexa server walk` is started only by the local server, and it streams a binary protocol on stdout. " + "It is not available to you.",
        },
        async (scope: string, options: { hidden?: boolean; depth?: string; width?: string }) => {
            const [{ runWalkCommand }, { DEFAULT_SEARCH_LIMITS }] = await Promise.all([
                import("../modules/fs/walk_child.ts"),
                import("../modules/fs/search_index.ts"),
            ]);
            await runWalkCommand(scope, options, { maxDepth: DEFAULT_SEARCH_LIMITS.maxDepth, width: DEFAULT_SEARCH_LIMITS.width });
        },
    );

    const analysisCmd = cli.command("analysis").description("Manage analyses (grouping)");

    registerAction(
        analysisCmd
            .command("set-project")
            .description("Move an analysis into another project")
            .argument("<analysis>", "Analysis to move, by id or name")
            .argument("<project>", "Target project, by id or name"),
        "instance",
        {
            kind: "blocked",
            reason:
                "`inflexa analysis set-project` changes the project of an analysis, and with it the sources and the sibling analyses that it reads. " +
                "Only the user moves an analysis. Ask the user to run it themselves.",
        },
        async (analysisRef: string, projectRef: string) => {
            const { analysisSetProject } = await import("../client/commands/analyses.ts");
            await analysisSetProject(analysisRef, projectRef);
        },
    );

    // Real git-style nested subcommands — the reason for moving off cac, which could
    // not match a two-word command like `project new` (it compares only the first
    // positional token to a command name).
    const project = cli.command("project").description("Manage projects: each analysis belongs to one project, and reads its sources");

    registerAction(
        project
            .command("new")
            .description("Create a project")
            .argument("<name>", "Name for the project")
            .option("--description <text>", "A short description")
            .option("--tags <tags>", "Comma-separated tags"),
        "instance",
        { kind: "approval" },
        async (name: string, options: { description?: string; tags?: string }) => {
            const { projectNew } = await import("../client/commands/projects.ts");
            await projectNew(name, { description: options.description, tags: options.tags });
        },
    );

    // Read-only: `GET /api/v1/projects` (client/commands/projects.ts).
    registerAction(project.command("ls").description("List projects"), "instance", { kind: "auto", safeFlags: [] }, async () => {
        const { projectLs } = await import("../client/commands/projects.ts");
        await projectLs();
    });

    // The customization commands. Each one is a client of the routes under `/api/v1` (client/commands/customization.ts).
    // A read is `auto`, and its one option, `--json`, only shapes the output. A change is `approval`.
    const agent = cli.command("agent").description("Manage the agents: the built-in agents, your custom agents, and the drafts");

    registerAction(
        agent.command("ls").description("List the agents, with the gaps of each draft").option("--json", "Print the list as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["json"] },
        async (options: { json?: boolean }) => {
            const { agentLs } = await import("../client/commands/customization.ts");
            await agentLs(options);
        },
    );

    registerAction(
        agent
            .command("show")
            .description("Show one agent: its attachments, your changes, and its gaps")
            .argument("<id>", "The agent to show")
            .option("--json", "Print the agent as JSON, with its prompt"),
        "instance",
        { kind: "auto", safeFlags: ["json"] },
        async (id: string, options: { json?: boolean }) => {
            const { agentShow } = await import("../client/commands/customization.ts");
            await agentShow(id, options);
        },
    );

    registerAction(
        agent
            .command("clone")
            .description("Copy an agent into a new agent file of the same role, whose prompt you can edit")
            .argument("<id>", "The agent to copy: a built-in agent of any role, or a custom agent")
            .argument("<new-id>", "The id of the new agent: lowercase letters, digits, and hyphens")
            .option("--description <text>", "The description of the new agent; the planner reads it to give steps to an executor")
            .option("--use", "Make the new agent the active agent of its role"),
        "instance",
        { kind: "auto", safeFlags: ["description", "use"] },
        async (id: string, newId: string, options: { description?: string; use?: boolean }) => {
            const { agentClone } = await import("../client/commands/customization.ts");
            await agentClone(id, newId, options);
        },
    );

    registerAction(
        agent
            .command("set")
            .description("Change the description or the prompt of a custom agent")
            .argument("<id>", "The custom agent; a built-in agent is read-only")
            .option("--description <text>", "The new description; the planner reads it to give steps to an executor")
            .option("--prompt <text>", "The new prompt body")
            .option("--prompt-file <path>", "A file that holds the new prompt body")
            .option("--analysis <id|name>", "Read a relative --prompt-file path inside the workspace of this analysis"),
        "instance",
        { kind: "auto", safeFlags: ["description", "prompt", "promptFile"], exactGrant: true, workspacePaths: true, workspacePathFlags: ["promptFile"] },
        async (id: string, options: { description?: string; prompt?: string; promptFile?: string; analysis?: string }) => {
            const { agentSet } = await import("../client/commands/customization.ts");
            await agentSet(id, options);
        },
    );

    registerAction(
        agent
            .command("use")
            .description("Make an agent the active agent of its role, for example a clone of the planner")
            .argument("<id>", "The agent; the built-in agent of the role restores the default"),
        "instance",
        { kind: "auto", safeFlags: [] },
        async (id: string) => {
            const { agentUse } = await import("../client/commands/customization.ts");
            await agentUse(id);
        },
    );

    registerAction(
        agent
            .command("find")
            .description("List the agent files in the agent directories of other harnesses, for `agent import`")
            .option("--json", "Print the list as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["json"] },
        async (options: { json?: boolean }) => {
            const { agentFind } = await import("../client/commands/customization.ts");
            await agentFind(options);
        },
    );

    registerAction(
        agent
            .command("import")
            .description("Convert the agent file of another harness into an agent file of Inflexa")
            .argument("<file...>", "The agent files to convert: absolute, or relative to the working directory")
            .option("--role <role>", "The role of each new agent, for example reporter (default: executor)")
            .option("--analysis <id|name>", "Read a relative path inside the workspace of this analysis")
            .option("--replace", "Overwrite a custom agent of the same id, and keep the replaced version; a built-in agent stays refused"),
        "instance",
        // `--replace` keeps the replaced version, which an import of it restores, thus it runs with no prompt.
        { kind: "auto", safeFlags: ["role", "replace"], exactGrant: true, workspacePaths: true },
        async (files: string[], options: { role?: string; analysis?: string; replace?: boolean }) => {
            const { agentImport } = await import("../client/commands/customization.ts");
            await agentImport(files, options);
        },
    );

    registerAction(
        agent
            .command("export")
            .description("Copy the file of a custom agent, for example to edit it and import it again")
            .argument("<id>", "The custom agent")
            .argument("<file>", "The file to write: absolute, or relative to the working directory")
            .option("--analysis <id|name>", "Write a relative path inside the workspace of this analysis")
            .option("--replace", "Overwrite the file if it exists"),
        "instance",
        { kind: "auto", safeFlags: [], exactGrant: true, workspacePaths: true },
        async (id: string, file: string, options: { analysis?: string; replace?: boolean }) => {
            const { agentExport } = await import("../client/commands/customization.ts");
            await agentExport(id, file, options);
        },
    );

    registerAction(
        agent.command("enable").description("Turn agents on").argument("<id...>", "The agents to turn on"),
        "instance",
        { kind: "auto", safeFlags: [] },
        async (ids: string[]) => {
            const { agentSetEnabled } = await import("../client/commands/customization.ts");
            await agentSetEnabled(ids, true);
        },
    );

    registerAction(
        agent.command("disable").description("Turn agents off").argument("<id...>", "The agents to turn off"),
        "instance",
        { kind: "auto", safeFlags: [] },
        async (ids: string[]) => {
            const { agentSetEnabled } = await import("../client/commands/customization.ts");
            await agentSetEnabled(ids, false);
        },
    );

    registerAction(
        agent
            .command("attach")
            .description("Attach connectors, MCP servers, or skills of one kind to an agent")
            .argument("<id>", "The agent")
            .argument("<kind>", "connector, mcp, or skill")
            .argument("<name...>", "The connector ids, the MCP server names, or the skill names"),
        "instance",
        { kind: "auto", safeFlags: [] },
        async (id: string, kind: string, names: string[]) => {
            const { agentAttach } = await import("../client/commands/customization.ts");
            await agentAttach(id, kind, names, true);
        },
    );

    registerAction(
        agent
            .command("detach")
            .description("Detach connectors, MCP servers, or skills of one kind from an agent")
            .argument("<id>", "The agent")
            .argument("<kind>", "connector, mcp, or skill")
            .argument("<name...>", "The connector ids, the MCP server names, or the skill names"),
        "instance",
        { kind: "auto", safeFlags: [] },
        async (id: string, kind: string, names: string[]) => {
            const { agentAttach } = await import("../client/commands/customization.ts");
            await agentAttach(id, kind, names, false);
        },
    );

    registerAction(
        agent.command("rm").description("Delete custom agent files").argument("<id...>", "The custom agents to delete"),
        "instance",
        { kind: "approval" },
        async (ids: string[]) => {
            const { agentRm } = await import("../client/commands/customization.ts");
            await agentRm(ids);
        },
    );

    const skill = cli.command("skill").description("Manage the skills: the built-in skills and your custom skills");

    registerAction(
        skill.command("ls").description("List the built-in and the custom skills, with each problem").option("--json", "Print the list as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["json"] },
        async (options: { json?: boolean }) => {
            const { skillLs } = await import("../client/commands/customization.ts");
            await skillLs(options);
        },
    );

    registerAction(
        skill
            .command("find")
            .description("List the skills in a directory, or in the skill directories of other harnesses")
            .argument("[dir]", "The directory to read; absent, the usual skill directories of other harnesses")
            .option("--json", "Print the list as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["json"] },
        async (dir: string | undefined, options: { json?: boolean }) => {
            const { skillFind } = await import("../client/commands/customization.ts");
            await skillFind(dir, options);
        },
    );

    registerAction(
        skill
            .command("show")
            .description("Show one skill: its title, its category, its files, and its text")
            .argument("<name>", "The skill")
            .option("--json", "Print the skill as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["json"] },
        async (name: string, options: { json?: boolean }) => {
            const { skillShow } = await import("../client/commands/customization.ts");
            await skillShow(name, options);
        },
    );

    registerAction(
        skill
            .command("export")
            .description("Copy a skill to a folder, for example to edit it and import it again")
            .argument("<name>", "The skill, built-in or custom")
            .argument("<dir>", "The folder to write: absolute, or relative to the working directory")
            .option("--analysis <id|name>", "Write a relative path inside the workspace of this analysis")
            .option("--replace", "Overwrite the folder if it exists"),
        "instance",
        { kind: "auto", safeFlags: [], exactGrant: true, workspacePaths: true },
        async (name: string, dir: string, options: { analysis?: string; replace?: boolean }) => {
            const { skillExport } = await import("../client/commands/customization.ts");
            await skillExport(name, dir, options);
        },
    );

    registerAction(
        skill
            .command("import")
            .description("Copy skill directories into your custom skills")
            .argument("<dir...>", "The skill directories, each with its SKILL.md: absolute, or relative to the working directory")
            .option("--analysis <id|name>", "Read a relative path inside the workspace of this analysis")
            .option("--replace", "Overwrite a custom skill of the same name, and keep the replaced version; a built-in skill stays refused"),
        "instance",
        // `--replace` keeps the replaced version, which an import of it restores, thus it runs with no prompt.
        { kind: "auto", safeFlags: ["replace"], exactGrant: true, workspacePaths: true },
        async (dirs: string[], options: { analysis?: string; replace?: boolean }) => {
            const { skillImport } = await import("../client/commands/customization.ts");
            await skillImport(dirs, options);
        },
    );

    registerAction(
        skill.command("rm").description("Delete custom skills").argument("<name...>", "The custom skills to delete"),
        "instance",
        { kind: "approval" },
        async (names: string[]) => {
            const { skillRm } = await import("../client/commands/customization.ts");
            await skillRm(names);
        },
    );

    const template = cli.command("template").description("Manage custom script templates");

    registerAction(
        template.command("ls").description("List custom templates with their latest version, pin state, and gaps").option("--json", "Print the list as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["json"] },
        async (options: { json?: boolean }) => {
            const { templateLs } = await import("../client/commands/customization.ts");
            await templateLs(options);
        },
    );

    registerAction(
        template
            .command("show")
            .description("Show one custom template: its metadata, files, gaps, and TEMPLATE.md")
            .argument("<id>", "The template id")
            .option("--version <n>", "Show a specific integer version")
            .option("--json", "Print the template as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["version", "json"] },
        async (id: string, options: { version?: string; json?: boolean }) => {
            const { templateShow } = await import("../client/commands/customization.ts");
            await templateShow(id, options);
        },
    );

    registerAction(
        template
            .command("render")
            .description("Dry-run render a custom template id, ref, or local folder with slot values")
            .argument("<target>", "Template id, custom/<id>@<n>, or local template folder")
            .option("--slots <json>", "JSON object of slot values")
            .option("--version <n>", "Render a specific integer version")
            .option("--analysis <id|name>", "Resolve a relative folder path inside the workspace of this analysis")
            .option("--json", "Print the full render output as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["slots", "version", "json"], exactGrant: true, workspacePaths: true },
        async (target: string, options: { slots?: string; version?: string; analysis?: string; json?: boolean }) => {
            const { templateRender } = await import("../client/commands/customization.ts");
            await templateRender(target, options);
        },
    );

    registerAction(
        template
            .command("export")
            .description("Copy a custom template version to a folder to edit and re-import")
            .argument("<id>", "The template id")
            .argument("<dir>", "The folder to write: absolute, or relative to the working directory")
            .option("--version <n>", "Export a specific integer version")
            .option("--analysis <id|name>", "Write a relative path inside the workspace of this analysis")
            .option("--replace", "Overwrite the folder if it exists"),
        "instance",
        { kind: "auto", safeFlags: ["version"], exactGrant: true, workspacePaths: true },
        async (id: string, dir: string, options: { version?: string; analysis?: string; replace?: boolean }) => {
            const { templateExport } = await import("../client/commands/customization.ts");
            await templateExport(id, dir, options);
        },
    );

    registerAction(
        template
            .command("import")
            .description("Import template directories into custom templates")
            .argument("<dir...>", "Template directories, each with TEMPLATE.md and an entrypoint script")
            .option("--analysis <id|name>", "Read a relative path inside the workspace of this analysis")
            .option("--replace", "Update an unpinned template in place, or create the next version when pinned"),
        "instance",
        { kind: "auto", safeFlags: ["replace"], exactGrant: true, workspacePaths: true },
        async (dirs: string[], options: { analysis?: string; replace?: boolean }) => {
            const { templateImport } = await import("../client/commands/customization.ts");
            await templateImport(dirs, options);
        },
    );

    registerAction(
        template
            .command("rm")
            .description("Delete custom templates or a specific template version")
            .argument("<id...>", "The custom templates to delete")
            .option("--version <n>", "Delete only this integer version")
            .option("--force", "Delete even if a plan pinned the version"),
        "instance",
        { kind: "approval" },
        async (ids: string[], options: { version?: string; force?: boolean }) => {
            const { templateRm } = await import("../client/commands/customization.ts");
            await templateRm(ids, options);
        },
    );

    const connector = cli.command("connector").description("Manage the connectors: the outside services that agents query");

    registerAction(
        connector.command("ls").description("List the connectors, their settings, and the state of each credential").option("--json", "Print the list as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["json"] },
        async (options: { json?: boolean }) => {
            const { connectorLs } = await import("../client/commands/customization.ts");
            await connectorLs(options);
        },
    );

    registerAction(
        connector
            .command("set")
            .description("Change the settings of a connector")
            .argument("<id>", "The connector")
            .option("--endpoint <url>", "Point the connector at a different instance (an empty value restores the default)")
            .option("--credential <slot=name...>", "Name the credential of a slot (an empty name restores the default)"),
        "instance",
        { kind: "auto", safeFlags: [], exactGrant: true },
        async (id: string, options: { endpoint?: string; credential?: string[] }) => {
            const { connectorSet } = await import("../client/commands/customization.ts");
            await connectorSet(id, options);
        },
    );

    const credential = cli.command("credential").description("Manage the credentials: where the value of each secret comes from");

    registerAction(
        credential
            .command("ls")
            .description("List the credentials and whether each gives a value (never the value)")
            .option("--json", "Print the list as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["json"] },
        async (options: { json?: boolean }) => {
            const { credentialLs } = await import("../client/commands/customization.ts");
            await credentialLs(options);
        },
    );

    registerAction(
        credential
            .command("set")
            .description("Declare the source of a credential: an environment variable, a helper command, or a value that you type")
            .argument("<name>", "The credential name")
            .option("--env <var>", "Read the value from this environment variable (with no option, type the value in a masked prompt)")
            .option("--command <command>", "Read the value from the output of this command")
            .option("--format <format>", "The output format of the command: raw or exec-credential")
            .option("--ttl-ms <ms>", "How long a value of the command stays valid"),
        "instance",
        { kind: "auto", safeFlags: ["env"], exactGrant: true },
        async (name: string, options: { env?: string; command?: string; format?: string; ttlMs?: string }) => {
            const { credentialSet } = await import("../client/commands/customization.ts");
            await credentialSet(name, options);
        },
    );

    registerAction(
        credential.command("rm").description("Remove credentials and their stored values").argument("<name...>", "The credentials"),
        "instance",
        { kind: "approval" },
        async (names: string[]) => {
            const { credentialRm } = await import("../client/commands/customization.ts");
            await credentialRm(names);
        },
    );

    const mcp = cli.command("mcp").description("Manage the MCP servers that agents can use");

    registerAction(
        mcp.command("ls").description("List the MCP servers, with each problem and the sign-in state").option("--json", "Print the list as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["json"] },
        async (options: { json?: boolean }) => {
            const { mcpLs } = await import("../client/commands/customization.ts");
            await mcpLs(options);
        },
    );

    // `blocked`: the entry makes the host run a command, or send requests to a URL, that the caller wrote.
    registerAction(
        mcp
            .command("add")
            .description("Add an MCP server: a local command after `--`, or an HTTP server with --url")
            .argument("<name>", "The server name: lowercase letters, digits, and hyphens")
            .argument("[command...]", "The command of a local server and its arguments")
            .option("--url <url>", "The URL of an HTTP server")
            .option("--header <key=value...>", "A header of an HTTP server; a secret is a ${cred:<name>} reference")
            .option("--oauth", "The HTTP server signs in with OAuth (`inflexa mcp auth`)")
            .option("--env <key=value...>", "A variable of a local server; a secret is a ${cred:<name>} reference")
            .option("--approval <mode>", "never (the default) or always (ask before each call; only the chat agent and the reporter can attach the server)")
            .option("--scriptable", "Also give the tools to scripts (needs --approval never)")
            .option("--disabled", "Add the server turned off"),
        "instance",
        { kind: "approval", exactGrant: true },
        async (
            name: string,
            command: string[],
            options: { url?: string; header?: string[]; oauth?: boolean; env?: string[]; approval?: string; scriptable?: boolean; disabled?: boolean },
        ) => {
            const { mcpAdd } = await import("../client/commands/customization.ts");
            await mcpAdd(name, command, options);
        },
    );

    registerAction(
        mcp.command("find").description("List the MCP servers in the configs of other harnesses on this machine").option("--json", "Print the list as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["json"] },
        async (options: { json?: boolean }) => {
            const { mcpFind } = await import("../client/commands/customization.ts");
            await mcpFind(options);
        },
    );

    registerAction(
        mcp
            .command("import")
            .description("Copy an MCP server of a different harness; each of its values becomes a stored credential")
            .argument("<source-path>", "The config file that `inflexa mcp find` names")
            .argument("<name>", "The server name in that file")
            .option("--as <name>", "The name in this config"),
        "instance",
        { kind: "approval", exactGrant: true },
        async (sourcePath: string, name: string, options: { as?: string }) => {
            const { mcpImport } = await import("../client/commands/customization.ts");
            await mcpImport(sourcePath, name, options);
        },
    );

    registerAction(
        mcp
            .command("search")
            .description("Search the official MCP Registry")
            .argument("<text>", "Text of the name or the description")
            .option("--json", "Print the page as JSON"),
        "instance",
        { kind: "auto", safeFlags: ["json"] },
        async (text: string, options: { json?: boolean }) => {
            const { mcpSearch } = await import("../client/commands/customization.ts");
            await mcpSearch(text, options);
        },
    );

    registerAction(
        mcp
            .command("install")
            .description("Add a server of the MCP Registry; each secret becomes a stored credential")
            .argument("<registry-name>", "The name in the registry, for example io.github.owner/server")
            .option("--as <name>", "The name in this config")
            .option("--option <id>", "The install option that `inflexa mcp search` lists (default: the first)")
            .option("--input <key=value...>", "A value that the server asks for; a secret is typed in a masked prompt"),
        "instance",
        { kind: "approval", exactGrant: true },
        async (registryName: string, options: { as?: string; option?: string; input?: string[] }) => {
            const { mcpInstall } = await import("../client/commands/customization.ts");
            await mcpInstall(registryName, options);
        },
    );

    registerAction(
        mcp.command("enable").description("Turn MCP servers on").argument("<name...>", "The servers"),
        "instance",
        { kind: "auto", safeFlags: [] },
        async (names: string[]) => {
            const { mcpSetEnabled } = await import("../client/commands/customization.ts");
            await mcpSetEnabled(names, true);
        },
    );

    registerAction(
        mcp.command("disable").description("Turn MCP servers off").argument("<name...>", "The servers"),
        "instance",
        { kind: "auto", safeFlags: [] },
        async (names: string[]) => {
            const { mcpSetEnabled } = await import("../client/commands/customization.ts");
            await mcpSetEnabled(names, false);
        },
    );

    registerAction(
        mcp.command("rm").description("Remove MCP servers, with their tokens").argument("<name...>", "The servers"),
        "instance",
        { kind: "approval" },
        async (names: string[]) => {
            const { mcpRm } = await import("../client/commands/customization.ts");
            await mcpRm(names);
        },
    );

    // `blocked`: the sign-in and the sign-out are the acts of a person at a browser.
    registerAction(
        mcp.command("auth").description("Sign in to an MCP server in the browser").argument("<name>", "The server"),
        "instance",
        {
            kind: "blocked",
            reason:
                "`inflexa mcp auth` needs a person at a browser to sign in to the server. " +
                "It is not available to you — tell the user to run it themselves.",
        },
        async (name: string) => {
            const { mcpAuth } = await import("../client/commands/customization.ts");
            await mcpAuth(name);
        },
    );

    registerAction(
        mcp.command("logout").description("Delete the stored tokens of an MCP server").argument("<name>", "The server"),
        "instance",
        {
            kind: "blocked",
            reason:
                "`inflexa mcp logout` ends a sign-in that needs a person at a browser to make again. " +
                "It is not available to you — tell the user to run it themselves.",
        },
        async (name: string) => {
            const { mcpLogout } = await import("../client/commands/customization.ts");
            await mcpLogout(name);
        },
    );

    const prov = cli.command("prov").description("Provenance — the recorded history of an analysis's inputs and actions");

    // The analysis of a provenance command resolves through the server (`POST /api/v1/analyses/resolve`). An
    // ambiguous name fails with each candidate: a prov command never picks the newest of same-named analyses.
    async function provAnalysis(ref: string): Promise<AnalysisView> {
        const { requireAnalysisByRef } = await import("../client/commands/analyses.ts");
        return requireAnalysisByRef(ref);
    }

    // Stays `approval` (not `auto`): `export` writes the PROV document into the workspace by default.
    registerAction(
        prov
            .command("export")
            .description("Export an analysis's provenance document as PROV (writes into its workspace folder by default)")
            .argument("<analysis>", "Analysis whose provenance to export, by id or name")
            .option("--format <format>", "json (PROV-JSON) or provn (PROV-N)", "json")
            .option("--output <file>", "Write to this file instead of the analysis output folder")
            .option("--deidentify", "Replace user agent ids with an opaque actor id and omit inflexa:email before signing")
            .option("--actor-id <id>", "Custom opaque actor id to use with --deidentify"),
        "instance",
        { kind: "approval" },
        async (analysisRef: string, options: { format?: string; output?: string; deidentify?: boolean; actorId?: string }) => {
            const { provExport } = await import("../client/commands/prov.ts");
            await provExport(await provAnalysis(analysisRef), {
                format: options.format,
                output: options.output,
                deidentify: options.deidentify,
                actorId: options.actorId,
            });
        },
    );

    // Read-only: graph walk + print, no write imports (lineage.ts). All three options are
    // output-shaping (walk direction, hop bound, render format) — read-only over the whole graph.
    registerAction(
        prov
            .command("lineage")
            .description(
                "Trace lineage through the recorded provenance graph — <ref> is a file path, content hash, hash prefix, search string over paths/commands/tools, or record QName",
            )
            .argument("<analysis>", "Analysis whose provenance graph to walk, by id or name")
            .argument("<ref>", "What to trace: a file path, content hash, hash prefix, search string, or record QName")
            .option("--forward", "Walk forward: what was derived from this file")
            .option("--depth <n>", "Bound the walk to n generation hops (default: unbounded)")
            .option("--format <format>", "tree (human), json (flat graph), dot (Graphviz), or mermaid (flowchart source)", "tree"),
        "instance",
        { kind: "auto", safeFlags: ["forward", "depth", "format"] },
        async (analysisRef: string, ref: string, options: { forward?: boolean; depth?: string; format?: string }) => {
            const { provLineage } = await import("../client/commands/prov.ts");
            await provLineage(await provAnalysis(analysisRef), ref, options);
        },
    );

    // Read-only: chain/signature check; fs imports are `readFileSync`/`existsSync` only (verify.ts).
    registerAction(
        prov
            .command("verify")
            .description("Verify the integrity of an analysis's provenance chain and signature")
            .argument("<analysis>", "Analysis whose provenance chain to verify, by id or name"),
        "instance",
        { kind: "auto", safeFlags: [] },
        async (analysisRef: string) => {
            const { provVerify } = await import("../client/commands/prov.ts");
            await provVerify(await provAnalysis(analysisRef));
        },
    );

    // Read-only: run-scoped provenance summary (run_summary.ts). `--format` only shapes stdout.
    registerAction(
        prov
            .command("run")
            .description("Inspect everything a single analysis run executed (omit <runId> to list recorded runs)")
            .argument("<analysis>", "Analysis whose provenance to inspect, by id or name")
            .argument("[runId]", "Run id, QName, or unique prefix/suffix (omit to list recorded runs)")
            .option("--format <format>", "tree (human), json (structured), dot (Graphviz), or mermaid (flowchart source)", "tree"),
        "instance",
        { kind: "auto", safeFlags: ["format"] },
        async (analysisRef: string, runId: string | undefined, options: { format?: string }) => {
            const { provRun } = await import("../client/commands/prov.ts");
            await provRun(await provAnalysis(analysisRef), runId, options);
        },
    );

    // Read-only: attestation read + origin-pinned verify (verify.ts), no database needed.
    // Both `--key` (which could pin an attacker-supplied `.sig.json`) and `--allow-untrusted`
    // bypass the user's configured trust store, so both are excluded from `safeFlags` and escalate to approval.
    registerAction(
        prov
            .command("verify-file")
            .description("Verify an exported provenance file against its .sig.json attestation and trusted keys (no database needed)")
            .argument("<path>", "Exported provenance file to check against its .sig.json attestation")
            .option("--key <file-or-fingerprint>", "Pin verification to this key file (public JWK, prov_key.json, or .sig.json) or sha256:<hex> fingerprint")
            .option("--allow-untrusted", "Verify cryptographic integrity without requiring a pinned signer key"),
        "standalone",
        { kind: "auto", safeFlags: [] },
        async (path: string, options: { key?: string; allowUntrusted?: boolean }) => {
            const { runVerifyFile } = await import("../modules/prov/verify.ts");
            await runVerifyFile(path, options);
        },
    );

    const provKey = prov.command("key").description("Manage Ed25519 provenance signing keys and trusted export signers");

    registerAction(
        provKey
            .command("show")
            .description("Show this machine's Ed25519 provenance signing public key and RFC 7638 fingerprint")
            .option("--json", "Emit a machine-readable JSON object"),
        "standalone",
        { kind: "auto", safeFlags: ["json"] },
        async (options: { json?: boolean }) => {
            const { runProvKeyShow } = await import("../modules/prov/key_commands.ts");
            await runProvKeyShow(options);
        },
    );

    registerAction(
        provKey
            .command("ls")
            .description("List this machine's signing key and all pinned keys in prov_trusted_keys.json")
            .option("--json", "Emit a machine-readable JSON document"),
        "standalone",
        { kind: "auto", safeFlags: ["json"] },
        async (options: { json?: boolean }) => {
            const { runProvKeyLs } = await import("../modules/prov/key_commands.ts");
            runProvKeyLs(options);
        },
    );

    registerAction(
        provKey
            .command("trust")
            .description("Pin a collaborator's Ed25519 signer key in prov_trusted_keys.json")
            .argument("<name>", "Human alias for the trusted key")
            .argument("<key>", "sha256:<hex> fingerprint, public JWK JSON, prov_key.json, or .sig.json attestation file"),
        "standalone",
        {
            kind: "blocked",
            reason:
                "`inflexa prov key trust` mutates the local provenance trust store, which only a human operator may modify. " +
                "It is not available to you — tell the user to run it themselves.",
        },
        async (name: string, key: string) => {
            const { runProvKeyTrust } = await import("../modules/prov/key_commands.ts");
            await runProvKeyTrust(name, key);
        },
    );

    registerAction(
        provKey
            .command("rm")
            .description("Remove a pinned signer key from prov_trusted_keys.json by name or fingerprint")
            .argument("<ref>", "Pinned key alias or sha256:<hex> fingerprint"),
        "standalone",
        {
            kind: "blocked",
            reason:
                "`inflexa prov key rm` mutates the local provenance trust store, which only a human operator may modify. " +
                "It is not available to you — tell the user to run it themselves.",
        },
        async (ref: string) => {
            const { runProvKeyRm } = await import("../modules/prov/key_commands.ts");
            await runProvKeyRm(ref);
        },
    );

    const collectRepeated = (value: string, prev: string[]): string[] => [...prev, value];

    // Read-only: audits an exported PROV-JSON file for PHI/PII patterns and path allowlists, no database needed.
    // All three options only shape stdout or filter the read-only inspection.
    registerAction(
        prov
            .command("audit-phi")
            .description("Audit an exported PROV-JSON file for emails, PHI identifiers, DICOM PHI tags, and non-allowlisted paths (no database needed)")
            .argument("<path>", "Exported PROV-JSON file to audit")
            .option("--json", "Print the machine-readable JSON audit report")
            .option("--allow-path <prefix>", "Allow only paths under this prefix (repeatable)", collectRepeated, [])
            .option("--forbid-pattern <regex>", "Fail if any plaintext attribute matches this regular expression (repeatable)", collectRepeated, []),
        "standalone",
        { kind: "auto", safeFlags: ["json", "allowPath", "forbidPattern"] },
        async (path: string, options: { json?: boolean; allowPath?: string[]; forbidPattern?: string[] }) => {
            const { runAuditPhi } = await import("../modules/prov/verify.ts");
            runAuditPhi(path, options);
        },
    );

    // Anchor move-backstop: the manual fallback for folder moves that the automatic
    // reconciliation in `resolveAnchor` cannot settle on its own. All addressed by path.
    registerAction(
        cli
            .command("repair")
            .description("Reconcile the anchor marker at <path> (default: current directory)")
            .argument("[path]", "Folder whose anchor marker to reconcile (default: current directory)"),
        "instance",
        { kind: "approval" },
        async (path: string | undefined) => {
            const { anchorRepair } = await import("../client/commands/anchors.ts");
            await anchorRepair(path);
        },
    );

    registerAction(
        cli
            .command("relocate")
            .description("Re-point a moved anchor — one path pair, or all anchors under a prefix with --from/--to")
            .argument("[fromPath]", "Path the anchor is currently tracked at")
            .argument("[toPath]", "Path the folder lives at now")
            .option("--from <prefix>", "Path prefix to rewrite from (bulk mode)")
            .option("--to <prefix>", "Path prefix to rewrite to (bulk mode)"),
        "instance",
        {
            kind: "blocked",
            reason:
                "`inflexa relocate` rewrites the paths of the sources under a moved folder, and with them what each analysis of their projects reads. " +
                "Only the user relocates a folder. Ask the user to run it themselves.",
        },
        async (fromPath: string | undefined, toPath: string | undefined, options: { from?: string; to?: string }) => {
            const { anchorRelocate } = await import("../client/commands/anchors.ts");
            await anchorRelocate({ fromPath, toPath, from: options.from, to: options.to });
        },
    );

    registerAction(
        cli.command("prune").description("Drop anchors whose folders are confirmed gone and unrecoverable"),
        "instance",
        { kind: "approval" },
        async () => {
            const { anchorPrune } = await import("../client/commands/anchors.ts");
            await anchorPrune();
        },
    );

    // `blocked`, and not for the usual reason. The command replaces the very file the agent is running
    // from: `run_inflexa` spawns it as a child of this binary, and on Windows the swap renames the running
    // executable out of the way. A person upgrades on purpose, at a moment of their choosing; an agent has
    // no reason to change the tool underneath its own session.
    registerAction(
        cli.command("upgrade").description("Install the newest inflexa release, or name the command that does"),
        "machine",
        {
            kind: "blocked",
            reason:
                "`inflexa upgrade` replaces the inflexa binary you are running from. It is a deliberate, person-driven action. " +
                "It is not available to you — tell the user to run it themselves.",
        },
        async () => {
            const { upgrade } = await import("../modules/update/upgrade.ts");
            await upgrade();
        },
    );

    // GEO datasets → the analysis's folder. `download`, not `add`: it fetches a Series host-side and
    // stops, so naming it `add` would promise the one thing it does not do and collide with `source add`,
    // which is how files become sources. It writes files, so it is approval-gated; it attaches no source,
    // emits no provenance, and boots no runtime, so it never contends for the analysis lock.
    // The attach stays the user's separate, explicit step (`manage_sources` in chat, `source add` here).
    const geo = cli.command("geo").description("Work with NCBI GEO gene-expression datasets");
    registerAction(
        geo
            .command("download")
            .description("Download a GEO Series into the analysis's folder")
            .argument("<gse>", "GEO Series accession to download (e.g. GSE12345)")
            // No `--project`: a project scopes to a SET of analyses, and this command needs exactly one
            // folder. `resolveContext` answers a project ref with a picker, never a single analysis, so
            // the flag could only ever have failed — `--analysis` is the way to name a target.
            .option("--analysis <id|name>", "Operate on a specific analysis")
            .option("--max-size <size>", "Override the per-Series download ceiling (e.g. 500MB, 64GB)"),
        "instance",
        // A transfer: a Series is gigabytes over NCBI's link, so the agent's tool gives it no deadline and
        // the downloader ends it when the bytes stop. `--max-size` bounds the SIZE, never the time.
        { kind: "approval", transfer: true },
        async (gse: string, options: { analysis?: string; maxSize?: string }) => {
            const { runGeoDownload } = await import("../modules/geo/download.ts");
            const { resolveGeoDownloadFolder } = await import("../client/commands/geo.ts");
            await runGeoDownload(gse, options.maxSize, () => resolveGeoDownloadFolder({ analysis: options.analysis }));
        },
    );

    // Auth verbs grouped under one parent, à la `gh auth login|logout|status`.
    const auth = cli.command("auth").description("Manage authentication (Auth0 device flow)");

    // `blocked`: the device flow prints the code, then waits with no output until the user confirms it.
    // `run_inflexa` returns the output of a child only after it exits, thus the user would not see the code,
    // and the idle bound of the tool can end the wait first.
    registerAction(
        auth.command("login").description("Log in via the Auth0 device flow"),
        "machine",
        {
            kind: "blocked",
            reason:
                "`inflexa auth login` prints a device code and then waits for the user to confirm it, but this tool shows the output only after the command exits. " +
                "It is not available to you — ask the user to run `inflexa auth login` in a terminal.",
        },
        async () => {
            const { login } = await import("../modules/auth/login.ts");
            await login();
        },
    );

    registerAction(auth.command("logout").description("Log out and revoke the stored session"), "machine", { kind: "approval" }, async () => {
        const { logout } = await import("../modules/auth/logout.ts");
        await logout();
    });

    // Read-only: local JWT decode without any network round-trip (whoami.ts).
    registerAction(
        auth.command("whoami").description("Show the logged-in user and session status"),
        "standalone",
        { kind: "auto", safeFlags: [] },
        async () => {
            const { whoami } = await import("../modules/auth/whoami.ts");
            whoami();
        },
    );

    // Infrastructure-lifecycle family (`up`, `down`, `setup`): these mutate the very containers this
    // conversation runs on — `down` stops the Postgres the harness session is connected to, so even an
    // informed approval could sever the session mid-turn; `up`/`setup` re-provision the same stack. They
    // run fine headless, so unlike the TUI launchers there is no structural backstop — for this family the
    // declared `blocked` policy IS the gate, and the required-policy helper makes an undeclared lifecycle
    // command unrepresentable.
    registerAction(
        cli
            .command("up")
            .description(
                "Start the inflexa infrastructure containers (proxy + Postgres), sign in to the provider when the login is absent or dead, and boot a failed server again",
            ),
        "machine",
        {
            kind: "blocked",
            reason:
                "`inflexa up` manages the infrastructure containers this conversation depends on. " +
                "It is not available to you — ask the user to run it from their own shell.",
        },
        // A module does not import the client side, thus the registry asks the server to boot again after `up`.
        async () => {
            const { refuseServerOnOtherPort } = await import("../client/server.ts");
            await refuseServerOnOtherPort("inflexa up");
            const { up } = await import("../modules/infra/lifecycle.ts");
            if (!(await up())) {
                process.exitCode = 1;
                return;
            }
            const { bootServerAfterUp } = await import("../client/commands/server.ts");
            await bootServerAfterUp();
        },
    );

    registerAction(
        cli
            .command("down")
            .description("Stop the inflexa infrastructure containers")
            .option("--delete-data", "Delete Postgres data and proxy credentials (requires confirmation)"),
        "machine",
        {
            kind: "blocked",
            reason:
                "`inflexa down` stops the infrastructure containers — including the database this conversation is running on — " +
                "and would sever the session. It is not available to you — ask the user to run it from their own shell.",
        },
        // `down` stops the Postgres of a live server, which is the backend of each client, thus it refuses
        // while a server answers.
        async (options: { deleteData?: boolean }) => {
            const { refuseWhileServerAnswers } = await import("../client/server.ts");
            await refuseWhileServerAnswers("inflexa down");
            const { down } = await import("../modules/infra/lifecycle.ts");
            await down({ deleteData: options.deleteData ?? false });
        },
    );

    registerAction(
        cli
            .command("setup")
            .description("Install, authenticate, and start CLIProxyAPI and Postgres (Docker or Podman); optionally configure embeddings")
            .option("--no-auth", "Skip the provider authentication step")
            .option("--no-start", "Set up only; don't start the proxy or Postgres containers")
            .option("--no-postgres", "Skip the Postgres provisioning step")
            .option("--force", "Re-pull images even if they are already cached")
            .option(
                "--no-validate",
                "Skip the network probes that check an answered endpoint, model, and credential source. Local GGUF verification still runs",
            )
            .option("--yes", "Batch mode: never prompt — every unanswered question takes its default or fails. Implied when there is no terminal")
            // The split is by KIND, not by novelty: everything above toggles how this run behaves, while
            // everything below supplies a VALUE for a question the wizard would otherwise ask (plus the
            // file that carries those values). Grouping the answers keeps the flat `--help` list readable,
            // and each of them also works interactively, where it simply skips its prompt.
            // Set as the command's default option group so a new answer flag joins by position alone;
            // commander's lazily-created `-h, --help` stays under the plain "Options:" heading.
            .optionsGroup("Batch mode:")
            .option("--config <path>", "YAML answers file carrying any of the batch-mode answers; a flag overrides the file's answer for that question")
            .option("--connection <mode>", "How inflexa reaches models: cliproxy|direct (default cliproxy)")
            .option(
                "--provider <name>",
                "With cliproxy: the account kind to sign in — openai|claude (interactive runs only, the sign-in needs a browser). " +
                    "With --connection direct: the vendor slug recorded for the endpoint, e.g. anthropic, openai, deepseek",
            )
            .option("--base-url <url>", "Direct connections only: the endpoint inflexa sends model requests to, `/v1`-terminated")
            .option(
                "--observer-model <id>",
                "The model that writes the observation log of a long chat (default: the small model of the provider, else the chat model)",
            )
            .option(
                "--protocol <wire>",
                "Direct connections only: the endpoint's wire protocol — anthropic|openai|openai-compatible (inferred from the provider when omitted)",
            )
            .option(
                "--model <id>",
                "Model id to pin for the chat and sandbox roles; required for a direct connection in a non-interactive run. " +
                    "Under cliproxy it is checked against the account only once the proxy is up, so a rejected id fails setup after the stack is provisioned",
            )
            .option(
                "--auth-env <var>",
                "Direct connections only: name of the environment variable holding the endpoint credential (never the credential itself)",
            )
            .option("--auth-command <cmd>", "Direct connections only: command whose output supplies a refreshing endpoint credential")
            .option("--auth-scheme <scheme>", "How the credential is sent: x-api-key|bearer. Required with --auth-env or --auth-command")
            .option("--auth-format <format>", "How --auth-command's output is read: raw|exec-credential (default raw)")
            .option("--postgres-user <user>", "Postgres role the harness connects as")
            .option("--postgres-password <password>", "Password for that Postgres role (visible in argv — prefer the --config file)")
            .option("--postgres-port <port>", "Host port the Postgres container publishes")
            .option("--postgres-database <db>", "Postgres database the harness uses")
            .option("--postgres-host <host>", "Host the harness reaches Postgres at")
            .option("--resource-share <pct>", "Percentage (1-100) of this machine's CPU and memory sandboxes may use; persisted as the absolute budget")
            .option("--embeddings <mode>", "Configure embeddings non-interactively: local (built-in bge-small model)|api-key|off")
            .option("--embeddings-url <url>", "api-key embeddings only: the embedding endpoint's base URL")
            .option("--embeddings-model <id>", "api-key embeddings only: the embedding model id")
            .option("--embeddings-gguf <path>", "Local embeddings only: path to your own GGUF model file instead of the built-in one")
            .option(
                "--sandbox",
                "Start the three detached transfers (the two sandbox images and the package catalog). The flag is the multi-GB consent; nothing downloads without it",
            )
            .option(
                "--runtime <runtime>",
                "Container runtime to provision on: docker|podman. A hard gate — setup fails rather than falling back when it is not ready",
            ),
        "machine",
        {
            kind: "blocked",
            reason:
                "`inflexa setup` provisions and authenticates the infrastructure this conversation depends on. " +
                "It is not available to you — ask the user to run it from their own shell.",
        },
        // The answer flags arrive as `SetupAnswerFlags` (commander's camelCased spelling of each one) and
        // are handed on untouched: parsing, the `--config` file, merging, and the fail-before-mutate
        // validation all belong to modules/infra/setup_answers.ts, so the registry stays a declaration of
        // the surface rather than a second place where an answer's meaning is decided.
        async (
            options: SetupAnswerFlags & {
                auth: boolean;
                start: boolean;
                postgres: boolean;
                force?: boolean;
                validate: boolean;
                yes?: boolean;
            },
        ) => {
            const { claimSetupRun, refuseServerOnOtherPort } = await import("../client/server.ts");
            const { fail } = await import("../lib/cli.ts");
            await refuseServerOnOtherPort("inflexa setup");
            const release = (await claimSetupRun("inflexa setup")).match(
                (value) => value,
                (message) => fail(message),
            );
            const { setup } = await import("../modules/infra/setup.ts");
            try {
                await setup({
                    auth: options.auth,
                    start: options.start,
                    force: options.force ?? false,
                    postgres: options.postgres,
                    yes: options.yes,
                    validate: options.validate,
                    flags: {
                        config: options.config,
                        connection: options.connection,
                        provider: options.provider,
                        baseUrl: options.baseUrl,
                        protocol: options.protocol,
                        model: options.model,
                        observerModel: options.observerModel,
                        authEnv: options.authEnv,
                        authCommand: options.authCommand,
                        authScheme: options.authScheme,
                        authFormat: options.authFormat,
                        postgresUser: options.postgresUser,
                        postgresPassword: options.postgresPassword,
                        postgresPort: options.postgresPort,
                        postgresDatabase: options.postgresDatabase,
                        postgresHost: options.postgresHost,
                        resourceShare: options.resourceShare,
                        embeddings: options.embeddings,
                        embeddingsUrl: options.embeddingsUrl,
                        embeddingsModel: options.embeddingsModel,
                        embeddingsGguf: options.embeddingsGguf,
                        sandbox: options.sandbox,
                        runtime: options.runtime,
                    },
                });
            } finally {
                release();
            }
            // A server that waits for the setup boots now. A failed setup sets the exit code and asks nothing.
            if (process.exitCode === 1) return;
            const { bootServerAfterUp } = await import("../client/commands/server.ts");
            await bootServerAfterUp();
        },
    );

    // The catalog reference store, for a person and a cloud job. Each command is `blocked` for an agent,
    // because an agent gets reference data through the `download_ref` tool of the harness.
    const refs = cli.command("refs").description("Manage reference data mounted read-only in sandboxes at /mnt/refs");
    const REFS_AGENT_REASON = "Agents download reference data with the download_ref tool; the `inflexa refs` commands are for the user.";

    registerAction(
        refs
            .command("list")
            .description("List catalog options, links, sizes, and local state")
            .option("--urls", "Also print the exact upstream download URL of every file")
            .option("--json", "Emit a machine-readable JSON document instead of prose (artifact URLs always included; --urls has no effect)"),
        "standalone",
        { kind: "blocked", reason: REFS_AGENT_REASON },
        async (options: { urls?: boolean; json?: boolean }) => {
            const { runRefsList } = await import("../modules/refs/commands.ts");
            await runRefsList({ urls: options.urls ?? false, json: options.json ?? false });
        },
    );

    registerAction(
        refs
            .command("download")
            .description("Download selected catalog datasets from their upstream publishers and verify them")
            .argument("[ids...]", "Catalog dataset ids (interactive selection when omitted)")
            .option("--yes", "Skip the download confirmation")
            .option("--force", "Re-fetch even when already installed — repairs damage and refreshes mutable upstreams"),
        "machine",
        { kind: "blocked", reason: REFS_AGENT_REASON },
        async (ids: string[], options: { yes?: boolean; force?: boolean }) => {
            const { runRefsDownload } = await import("../modules/refs/commands.ts");
            await runRefsDownload(ids, options);
        },
    );

    registerAction(
        refs
            .command("verify")
            .description("Verify active managed datasets without changing them")
            .argument("[ids...]", "Catalog dataset ids (all installed datasets when omitted)")
            .option("--json", "Emit a machine-readable JSON document instead of prose"),
        "standalone",
        { kind: "blocked", reason: REFS_AGENT_REASON },
        async (ids: string[], options: { json?: boolean }) => {
            const { runRefsVerify } = await import("../modules/refs/commands.ts");
            await runRefsVerify(ids, { json: options.json ?? false });
        },
    );

    registerAction(
        refs.command("path").description("Print the public host reference-store path"),
        "standalone",
        { kind: "blocked", reason: REFS_AGENT_REASON },
        async () => {
            const { runRefsPath } = await import("../modules/refs/commands.ts");
            runRefsPath();
        },
    );

    // The sandbox images: the one runtime image and the derived provisioner
    // image. No variant exists, and no foreground pull exists anywhere — `pull`
    // starts the two detached transfer children and returns at once.
    const sandbox = cli.command("sandbox").description("Manage the sandbox images (the runtime image and the provisioner image)");

    // `approval` (not `auto`): `pull` starts multi-GB downloads. The hidden
    // `--run-transfer <kind>` is the detached child re-invoking itself.
    registerAction(
        sandbox
            .command("pull")
            .description("Start the two detached image transfers (the runtime image and the provisioner image) and return at once")
            .addOption(new Option(`${IMAGE_TRANSFER_FLAG} <kind>`).hideHelp()),
        "machine",
        { kind: "approval" },
        async (options: { runTransfer?: string }) => {
            if (options.runTransfer !== undefined) {
                if (options.runTransfer !== "runtime_image" && options.runTransfer !== "provisioner_image") {
                    process.exitCode = 1;
                    return;
                }
                const { runImageTransfer } = await import("../modules/libs/transfers.ts");
                await runImageTransfer(options.runTransfer);
                return;
            }
            const { sandboxPull } = await import("../modules/libs/pull.ts");
            sandboxPull();
        },
    );

    // Read-only diagnostic: must not write config (pull.ts); runtime `image inspect` is a query subprocess.
    registerAction(
        sandbox.command("status").description("Show the two images, the live transfer states, and the package-store summary"),
        "machine",
        { kind: "auto", safeFlags: [] },
        async () => {
            const { sandboxStatus } = await import("../modules/libs/pull.ts");
            await sandboxStatus();
        },
    );

    // `blocked`: an agent must not delete multi-GB assets of the user.
    registerAction(
        sandbox.command("remove").description("Remove the runtime image and the provisioner image from the engine; the store and the farms stay"),
        "machine",
        { kind: "blocked", reason: "Removing the sandbox images deletes multi-GB assets of the user; only the user runs it." },
        async () => {
            const { sandboxRemove } = await import("../modules/libs/pull.ts");
            await sandboxRemove();
        },
    );

    // The package store: the pool, the farms, and the catalog. The policies
    // come from the package-store-management spec: `add` and `download` are
    // `approval`, `ls` is `auto`, `link` is `auto` with `analysis` safe, and
    // `reclaim` is `approval`. No `store use` and no `store verify` exist.
    const store = cli.command("store").description("Manage the host package store (the pool, the per-analysis farms, and the catalog)");

    // The hidden flags: `--queued` is the agent route (enqueue, no flush), and
    // `--run-flush` is the detached flush child.
    registerAction(
        store
            .command("add")
            .description("Acquire one package into the package pool (PyPI, CRAN, or Bioconductor), behind an approval")
            .argument("[package]", "The one package to acquire")
            .option("--version <version>", "One exact version (the newest otherwise)")
            .option("--lang <ecosystem>", "The ecosystem: python or r (both searched otherwise)")
            .option("--analysis <ref>", "Extend the farm of this analysis after the commit (id or name)")
            .addOption(new Option("--queued").hideHelp())
            .addOption(new Option(STORE_FLUSH_FLAG).hideHelp()),
        "machine",
        { kind: "approval", ownAnalysisOnly: true },
        async (pkg: string | undefined, options: { version?: string; lang?: string; analysis?: string; queued?: boolean; runFlush?: boolean }) => {
            if (options.runFlush === true) {
                const { flushAndPrint } = await import("../modules/libs/store.ts");
                await flushAndPrint(env.packageStoreDir);
                return;
            }
            if (options.lang !== undefined && options.lang !== "python" && options.lang !== "r") {
                console.error(`\n  Unknown ecosystem "${options.lang}". Choose python or r.\n`);
                process.exitCode = 1;
                return;
            }
            const { runStoreAdd } = await import("../modules/libs/store.ts");
            await runStoreAdd(pkg, {
                version: options.version ?? null,
                lang: options.lang ?? null,
                analysis: options.analysis ?? null,
                queued: options.queued === true,
            });
        },
    );

    // `auto` with `analysis` and `lang` safe: a link writes symbolic links
    // into the farm of the named analysis and nothing else, and the pool
    // decides what can link. `--lang` only narrows which track answers a
    // name, thus no value of it changes the effect class. The agent passes
    // both flags on its natural call, so an unsafe listing here would make
    // the auto policy dead in practice (decision 19: a link takes no ask).
    registerAction(
        store
            .command("link")
            .description("Link packages the pool already holds into the farm of one analysis (no download, no container)")
            .argument("<packages...>", "The packages to link (name, or name==version)")
            .option("--analysis <ref>", "The analysis whose farm gains the links (id or name; the analysis of this folder otherwise)")
            .option("--lang <ecosystem>", "The ecosystem: python or r (necessary when both ecosystems hold a name)"),
        "instance",
        { kind: "auto", safeFlags: ["analysis", "lang"], ownAnalysisOnly: true },
        async (packages: string[], options: { analysis?: string; lang?: string }) => {
            if (options.lang !== undefined && options.lang !== "python" && options.lang !== "r") {
                console.error(`\n  Unknown ecosystem "${options.lang}". Choose python or r.\n`);
                process.exitCode = 1;
                return;
            }
            // The `run_inflexa` tool runs its subprocess inside the analysis folder, thus the folder names the
            // analysis and `--analysis` is the exception. `touch: false` — a link is not a sighting of the folder.
            const { resolveSingleAnalysisOrFail } = await import("../client/commands/analyses.ts");
            const analysis = await resolveSingleAnalysisOrFail(
                { analysis: options.analysis },
                "`inflexa store link` needs the analysis whose farm gains the links, and this folder anchors none. " +
                    "Pass `--analysis <id|name>`, and run `inflexa ls` to see the analyses this machine holds.",
                { touch: false },
            );
            const { storeLink } = await import("../client/commands/store.ts");
            await storeLink(analysis, packages, options.lang);
        },
    );

    // Read-only: the packages, the farms, the flights, the queue, the disk.
    registerAction(
        store.command("ls").description("List the packages, the farms, the live flights, and the disk use of the package store"),
        "machine",
        { kind: "auto", safeFlags: [] },
        async () => {
            const { runStoreLs } = await import("../modules/libs/store.ts");
            await runStoreLs();
        },
    );

    // `approval`: the catalog download moves gigabytes. The hidden
    // `--run-transfer` is the detached child.
    registerAction(
        store
            .command("download")
            .description("Start the detached catalog transfer from GitHub Packages, or report why none is necessary")
            .option("--update", "Apply a moved catalog tag (replaces the dependency graph whole)")
            .option("--foreground", "Run the transfer in this process and carry the outcome in the exit code (for a one-shot container)")
            .addOption(new Option(CATALOG_TRANSFER_FLAG).hideHelp()),
        "machine",
        { kind: "approval" },
        async (options: { update?: boolean; runTransfer?: boolean; foreground?: boolean }) => {
            if (options.runTransfer === true) {
                const { runCatalogTransfer } = await import("../modules/libs/store_download.ts");
                await runCatalogTransfer({ storeRoot: env.packageStoreDir, update: options.update ?? false });
                return;
            }
            const { runStoreDownload } = await import("../modules/libs/store.ts");
            await runStoreDownload({ update: options.update, foreground: options.foreground });
        },
    );

    // `approval`: a cancel stops a transfer the user started and drops its
    // partial staged tree.
    registerAction(
        store.command("cancel").description("Stop the live catalog transfer and remove the partial staged tree; installed content stays"),
        "machine",
        { kind: "approval" },
        async () => {
            const { runStoreCancel } = await import("../modules/libs/store.ts");
            await runStoreCancel();
        },
    );

    // `approval`: the reclaim deletes pool content that no farm references.
    registerAction(
        store.command("reclaim").description("Remove store content that no farm references, after a preview inside the exclusivity window"),
        "machine",
        { kind: "approval" },
        async () => {
            const { runStoreReclaim } = await import("../modules/libs/store.ts");
            await runStoreReclaim();
        },
    );

    // `blocked`: the SBOM is an export for the user to run in a terminal and redirect. A conversation
    // has no use for it.
    registerAction(
        cli
            .command("sbom")
            .description(
                "Print the CycloneDX SBOM of this installation: the CLI binary, the two sandbox images, and the package store on this host, merged into one document",
            ),
        "machine",
        {
            kind: "blocked",
            reason: "`inflexa sbom` is a terminal export for the user, who redirects its output to a file. It is not available to you — ask the user to run it themselves.",
        },
        async () => {
            const { sbomAction } = await import("../modules/sbom/sbom.ts");
            await sbomAction();
        },
    );

    // The default action of the root turns off the implicit help command of commander. This command takes its place,
    // and it adds the `env` topic.
    registerAction(
        cli
            .command("help")
            .description("Show the help of a command, or `inflexa help env` for the paths and the environment variables")
            .argument("[topic]", "A command name, or env"),
        "standalone",
        { kind: "auto", safeFlags: [] },
        (topic: string | undefined) => {
            if (topic === "env") {
                process.stdout.write(`${renderEnvHelp().trimStart()}\n`);
                return Promise.resolve();
            }
            const command = topic === undefined ? cli : cli.commands.find((candidate) => candidate.name() === topic);
            if (command === undefined) cli.error(`error: unknown help topic '${topic ?? ""}'`);
            else command.help();
            return Promise.resolve();
        },
    );

    for (const [heading, names] of HELP_GROUPS) {
        for (const command of cli.commands) if (names.includes(command.name())) command.helpGroup(heading);
    }
    // Commander prints the groups in the order of their first command. The root help puts them in the order of HELP_GROUPS.
    const headings = HELP_GROUPS.map(([heading]) => heading);
    cli.configureHelp({
        groupItems<T extends Command | Option>(unsortedItems: T[], visibleItems: T[], getGroup: (item: T) => string): Map<string, T[]> {
            const groups = new Help().groupItems(unsortedItems, visibleItems, getGroup);
            return new Map([...groups].toSorted(([a], [b]) => headings.indexOf(a) - headings.indexOf(b)));
        },
    });

    return cli;
}

/** The root command. `src/index.ts` wires telemetry/logging, then calls `cli.parseAsync()`. */
export const cli = buildProgram();
