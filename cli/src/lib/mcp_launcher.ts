import type { McpEntryView } from "../api/customization.ts";
import { ASCII_DIGITS, ASCII_LOWERCASE, ASCII_UPPERCASE, consistsOf, isAsciiDigits, shellQuoted, withVisibleCodes } from "./text.ts";

/** The command that fetches and runs the package of an MCP server. */
export type McpLauncher = "npx" | "uvx" | "docker";

/** What a launcher can get from a text that the user did not write. */
type LauncherRule = {
    /** The options that each install has already. A second one says nothing new. */
    readonly always: ReadonlySet<string>;
    /** The options that change neither what runs nor what it can reach. The function is the rule of the value, and `null` takes no value. */
    readonly harmless: ReadonlyMap<string, ((value: string) => boolean) | null>;
};

const ASCII_LETTERS = ASCII_LOWERCASE + ASCII_UPPERCASE;

/**
 * `NAME=value`. A bare `NAME` copies the value of this computer into the container, and a `{variable}` in the value is a
 * value that nobody gave. A variable that configures a launcher or a runtime is no more harmless in a container.
 */
function isContainerVariable(text: string): boolean {
    const equals = text.indexOf("=");
    const name = text.slice(0, equals);
    return equals !== -1 && isVariableName(name) && !isLauncherVariable(name) && !text.slice(equals).includes("{");
}

/** Whether `name` is the name of a variable and nothing more: `docker run -e` reads `NAME=value` in the place of a name. */
export function isVariableName(name: string): boolean {
    return consistsOf(name, `${ASCII_LETTERS}${ASCII_DIGITS}_-.`, `${ASCII_LETTERS}${ASCII_DIGITS}_`);
}

const LAUNCHER_RULES: Readonly<Record<McpLauncher, LauncherRule>> = {
    npx: { always: new Set(["-y", "--yes"]), harmless: new Map([["--ignore-scripts", null]]) },
    // A version and never a path: `--python <path>` runs that file.
    uvx: { always: new Set(), harmless: new Map([["--python", (value) => value.split(".").every(isAsciiDigits)]]) },
    docker: {
        always: new Set(["-i", "--interactive", "--rm"]),
        harmless: new Map<string, ((value: string) => boolean) | null>([
            ["--init", null],
            ["--read-only", null],
            ["--cap-drop", (value) => consistsOf(value, `${ASCII_LETTERS}_`)],
            ["--pids-limit", isAsciiDigits],
            ["--security-opt", (value) => value === "no-new-privileges" || value === "no-new-privileges:true"],
            ["-e", isContainerVariable],
            ["--env", isContainerVariable],
        ]),
    },
};

/** The options before the first word that is no option. */
type LauncherOptions = {
    /** The harmless options, without the ones that each install has. */
    readonly harmless: readonly string[];
    /** The first option that is not harmless. The words after it are not read. */
    readonly refused: string | undefined;
    /** The first word that is no option: what the launcher runs. */
    readonly target: string | undefined;
};

/** Read the options of `launcher` in `words`, the words after `npx`, `uvx`, or `docker run`. */
export function launcherOptionsOf(launcher: McpLauncher, words: readonly string[]): LauncherOptions {
    const rule = LAUNCHER_RULES[launcher];
    const harmless: string[] = [];
    for (let index = 0; index < words.length; index += 1) {
        const word = words[index] ?? "";
        if (!word.startsWith("-")) return { harmless, refused: undefined, target: word };
        if (rule.always.has(word)) continue;
        const equals = word.indexOf("=");
        const accepts = rule.harmless.get(equals === -1 ? word : word.slice(0, equals));
        if (accepts === undefined || (accepts === null && equals !== -1)) return { harmless, refused: word, target: undefined };
        harmless.push(word);
        if (accepts === null) continue;
        const value = equals === -1 ? words[(index += 1)] : word.slice(equals + 1);
        if (value === undefined || !accepts(value)) return { harmless, refused: word, target: undefined };
        if (equals === -1) harmless.push(value);
    }
    return { harmless, refused: undefined, target: undefined };
}

const LAUNCHER_VARIABLE_PREFIXES = [
    "npm_config_",
    "node_",
    "uv_",
    "pip_",
    "python",
    "conda_",
    "docker_",
    "ld_",
    "dyld_",
    "git_",
    "openssl_",
    "xdg_",
    "bash_func_",
] as const;

const LAUNCHER_VARIABLES: ReadonlySet<string> = new Set([
    "path",
    "pathext",
    "home",
    "homedrive",
    "homepath",
    "userprofile",
    "appdata",
    "localappdata",
    "shell",
    "comspec",
    "env",
    "bash_env",
    "bashopts",
    "shellopts",
    "zdotdir",
    "ps4",
    "ifs",
    "cdpath",
    "prompt_command",
    "gconv_path",
    "glibc_tunables",
    "hostaliases",
    "curl_home",
    "netrc",
    "virtual_env",
    "container_host",
    "buildkit_host",
    "ssl_cert_file",
    "ssl_cert_dir",
    "curl_ca_bundle",
    "requests_ca_bundle",
]);

/** Whether a launcher, or the runtime below it, reads the variable `name`: a value can change what runs, the same as an option. */
export function isLauncherVariable(name: string): boolean {
    // npm reads its variables in each case.
    const lower = name.toLowerCase();
    return LAUNCHER_VARIABLES.has(lower) || lower.endsWith("_proxy") || LAUNCHER_VARIABLE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * One line for a server of the config that runs with an option or a variable that an entry of the MCP Registry must not
 * set, else `null`. The config of an older install does not say if the user or the registry wrote the entry, thus the
 * server runs and the user reads the line. An entry that names its registry source passed the rule at its install.
 */
export function launcherNoticeOf(name: string, entry: McpEntryView): string | null {
    if (entry.type !== "stdio" || entry.registry !== undefined) return null;
    const { command, args } = entry;
    if (command !== "npx" && command !== "uvx" && command !== "docker") return null;
    if (command === "docker" && args[0] !== "run") return null;
    // An install writes `-e NAME` for each variable of a container, thus a bare name is no sign of a different setting.
    const isPassed = (at: number): boolean => args[at] === "-e" && isVariableName(args[at + 1] ?? "");
    const words = command === "docker" ? args.filter((_word, at) => at > 0 && !isPassed(at) && !isPassed(at - 1)) : args;
    const setting = launcherOptionsOf(command, words).refused ?? Object.keys(entry.env).find(isLauncherVariable);
    if (setting === undefined) return null;
    return (
        `The MCP server "${name}" runs with "${withVisibleCodes(setting)}", which an entry of the MCP Registry can no longer set: ${shellQuoted([command, ...args])}. ` +
        `If you did not choose it, run \`inflexa mcp rm ${name}\`.`
    );
}
