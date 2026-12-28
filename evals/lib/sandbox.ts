/**
 * A sandbox step agent in a trial, with no sandbox.
 *
 * Each trial gets a throwaway analysis tree on the host, and the agent of the case is built over it with the same
 * factory as the CLI. The workspace tools, the package listing, the link tool, the skill tools, and `report`
 * are real. Only the exec of a command is scripted: a case rule, else a default rule, gives the exit code, the output,
 * and the files that the command writes. A command is never run on the host, because its argv is model output.
 */

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve, sep } from "node:path";

import { okAsync } from "neverthrow";
import { z } from "zod";

import { buildProfilerAgent, buildStepAgent, type SandboxAgentDeps } from "@inflexa-ai/harness/agents/sandbox/index.js";
import { resolveOwned, type OwnedCatalog } from "@inflexa-ai/harness/catalog/equip.js";
import { agentIdentityOf } from "@inflexa-ai/harness/catalog/resolve.js";
import { agentOrThrow } from "@inflexa-ai/harness/catalog/sign-in.js";
import type { StepSetupSnapshot } from "@inflexa-ai/harness/catalog/snapshot.js";
import { createPool } from "@inflexa-ai/harness/lib/storage.js";
import type { ToolOutputStore } from "@inflexa-ai/harness/loop/tool-output.js";
import type { AgentDefinition } from "@inflexa-ai/harness/loop/types.js";
import type { Tool } from "@inflexa-ai/harness/tools/define-tool.js";
import { unusedChatProvider } from "@inflexa-ai/harness/providers/__fixtures__/chat-provider.js";
import { leaseOverClient } from "@inflexa-ai/harness/sandbox/__fixtures__/leases.js";
import { FARM_LOCK_FILE } from "@inflexa-ai/harness/sandbox/farm.js";
import { createFileMetadataCell, type FileMetadataCell } from "@inflexa-ai/harness/tools/sandbox/submit-file-metadata.js";
import type { PackageQuery } from "@inflexa-ai/harness/sandbox/package-identity.js";
import type { TemplateSource } from "@inflexa-ai/harness/tools/knowledge/client.js";
import type { StepTemplate } from "@inflexa-ai/harness/tools/knowledge/run-template.js";
import { decodeTable } from "@inflexa-ai/harness/report-model/production-resolver.js";
import { STEP_WORK_DIR } from "@inflexa-ai/harness/workspace/paths.js";
import type { ExecRequest, ExecResult, PackageRequestOutcome } from "@inflexa-ai/harness/sandbox/types.js";
import { DATA_PROFILE_RUN_LITERAL } from "@inflexa-ai/harness/contracts/data-profile.js";
import { buildSetMenu } from "@inflexa-ai/harness/input-scan/menu.js";
import { scanInputTree } from "@inflexa-ai/harness/input-scan/scan.js";
import { detectSets } from "@inflexa-ai/harness/input-scan/detect-sets.js";
import { readHeaders } from "@inflexa-ai/harness/input-scan/enrich.js";
import { readoutTargets } from "@inflexa-ai/harness/input-scan/readout-budget.js";
import { makeSession } from "@inflexa-ai/harness/providers/__fixtures__/session.js";
import { buildIndexRootProfilesOrientation } from "@inflexa-ai/harness/app/data-profile-orientation.js";
import { ProfileSubmissionSchema } from "@inflexa-ai/harness/schemas/data-profile-schemas.js";
import {
    buildDataProfileResult,
    composeProfilerSeed,
    createSubmitProfileTool,
    resolveSubmission,
    type ProfileScan,
} from "@inflexa-ai/harness/tasks/data-profile.js";
import { createWorkspaceFilesystem } from "@inflexa-ai/harness/workspace/filesystem.js";
import { createWorkspaceDiskFiles, INDEX_ROOT_FILES_DIR, INDEX_ROOT_PROFILE_DIR } from "@inflexa-ai/harness/workspace/disk-roots.js";

import { evalCatalogOf, evalServices, stepInstanceTools } from "./agent.js";
import { evalDownloads } from "./downloads.js";
import { ANALYSIS_ID, evalProjectView, SOURCE_ID, SOURCE_NAME, sourceScope } from "./project.js";
import { generateInputs, openRealSandbox, type RealSandbox } from "./docker-exec.js";

export { ANALYSIS_ID };
export const RUN_ID = "run-001";

const REPO = join(import.meta.dir, "..", "..");

const TRIALS_DIR = join(REPO, "tmp", "evals", "sandbox");

/** A package of the farm lock of a trial. */
export type LockedPackage = { readonly name: string; readonly version: string; readonly track: "python" | "cran" | "bioconductor" };

/** One command as a rule reads it. */
export type ExecView = {
    /** The argv, or the words of the shell line of a one-element command. */
    readonly argv: readonly string[];
    /** The shell line of a one-element command, else the argv joined with spaces. */
    readonly line: string;
    /** The in-sandbox working directory of the command. */
    readonly cwd: string;
    /** The text of an in-sandbox path or of a path relative to `cwd`. Absent when no file is there. */
    readonly read: (path: string) => string | undefined;
    /** The entries of a directory, in the same path forms. Absent when no directory is there. */
    readonly list: (path: string) => readonly string[] | undefined;
};

/** What a scripted command gives. `writes` are files, relative to the working directory of the step, that the command leaves. */
export type ExecReply = {
    readonly exitCode: number;
    readonly stdout?: string;
    readonly stderr?: string;
    readonly writes?: Readonly<Record<string, string>>;
};

/** A rule gives the reply to a command, or nothing when the command is not its own. */
export type ExecRule = (view: ExecView) => ExecReply | undefined;

export type SandboxSetup = {
    readonly agentId: string;
    readonly stepId: string;
    /**
     * The files of the trial before the step. A key that starts with `/project/{sourceId}/` is a staged file of the
     * source of the cases (`lib/project.ts`), and the data profiler profiles them. Each other key is an analysis-relative path.
     */
    readonly files: Readonly<Record<string, string>>;
    /** The packages that the farm of the analysis holds. */
    readonly packages: readonly LockedPackage[];
    /** The answer of a link of one package. Absent: the package is absent, and no acquisition can bring it. */
    readonly link?: (query: PackageQuery) => PackageRequestOutcome;
    /** The rules of the case, before the default rules. */
    readonly exec?: readonly ExecRule[];
    /** The template of a template step, and the source that serves it. Present: the agent holds `run_template`. An operation that the source omits refuses. */
    readonly template?: { readonly step: StepTemplate; readonly source: Partial<TemplateSource> };
    /**
     * A Python program that writes the binary inputs of a real trial under the working directory of the program,
     * which is the root of the staged files of the source. A scripted trial reads the stub text of `files` in their place.
     */
    readonly generate?: string;
    /**
     * The case answers a link or makes a command fail with its own rules. A real sandbox and the real farm give other
     * answers, thus a run with `--exec docker` runs the trial of this case with its rules.
     */
    readonly scriptedOnly?: boolean;
    /**
     * The text of the file that a download of a source gives at a path. Present: each file that `download` reports as
     * downloaded lands in the project of the trial at the path of the report, as the real tool leaves it.
     */
    readonly downloads?: (source: string, path: string) => string;
};

/** How a command of a trial runs: the rules of the case, or a container of the sandbox image. */
export type ExecMode = "scripted" | "docker";

/** The agent id of the data profiler, which profiles the staged files of the source before any run. */
export const PROFILER_ID = "data-profiler";

/** The id that owns the tree of a trial: the analysis of a step, or the source of the profiler. */
function resourceIdOf({ agentId }: Pick<SandboxSetup, "agentId">): string {
    return agentId === PROFILER_ID ? SOURCE_ID : ANALYSIS_ID;
}

/** The working directory of a setup in the tree of the trial: the step directory of the run, or the scratch of the profiler. */
function workingPathOf(setup: Pick<SandboxSetup, "agentId" | "stepId">): string {
    return setup.agentId === PROFILER_ID ? `runs/${DATA_PROFILE_RUN_LITERAL}/profile` : `runs/${RUN_ID}/${setup.stepId}/${STEP_WORK_DIR}`;
}

/** The in-sandbox working directory of a setup. */
export function workingDirOf(setup: Pick<SandboxSetup, "agentId" | "stepId">): string {
    return `/${resourceIdOf(setup)}/${workingPathOf(setup)}`;
}

/** A sandbox agent in one trial: the agent, the files that the step left, and the commands that no rule answered. */
export type SandboxTrial = {
    readonly agent: AgentDefinition;
    /** The first message of a profiler trial, which the scan of the tree of the trial composes. */
    readonly seed?: string;
    /** A profiler trial: the orientation that a planner or a step reads from a submission of the profiler. */
    readonly orientationOf?: (submission: unknown) => Promise<string>;
    readonly unscripted: readonly string[];
    /** The cell of `submit_file_metadata` of a step agent, for the file-metadata request after the task. */
    readonly fileMetadata?: FileMetadataCell;
    /** The text of each file under the working directory, by working-directory-relative path. */
    files(): Promise<Readonly<Record<string, string>>>;
    /** The agent with each file of its `download` written into the project of the trial, when the setup gives `downloads`. */
    landDownloads(agent: AgentDefinition): AgentDefinition;
    dispose(): Promise<void>;
};

const DownloadReportSchema = z.object({
    downloads: z.array(z.object({ source: z.string(), status: z.string(), path: z.string().optional(), paths: z.array(z.string()).optional() })),
});

/** The tool with each file that its ok result reports as downloaded written by `land`. */
function landing(tool: Tool, land: (source: string, path: string) => void): Tool {
    return {
        ...tool,
        execute: async (input, ctx) => {
            const result = await tool.execute(input, ctx);
            const report = result.isOk() ? DownloadReportSchema.safeParse(result.value) : undefined;
            for (const item of report?.success === true ? report.data.downloads : []) {
                if (item.status !== "downloaded" || item.path === undefined) continue;
                for (const path of item.paths ?? [item.path]) land(item.source, path);
            }
            return result;
        },
    };
}

// The top-level modules of `sys.stdlib_module_names` (Python 3.14), plus the modules that PEP 594 removed in 3.13,
// thus the list covers the Python 3.12 of the lock. An extra name only lets an import through.
const PYTHON_STDLIB = new Set(
    (
        "abc aifc annotationlib antigravity argparse array ast asyncio atexit audioop base64 bdb binascii bisect " +
        "builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall " +
        "compression concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses " +
        "datetime dbm decimal difflib dis doctest email encodings ensurepip enum errno faulthandler fcntl filecmp " +
        "fileinput fnmatch fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip " +
        "hashlib heapq hmac html http idlelib imaplib imghdr importlib inspect io ipaddress itertools json keyword " +
        "lib2to3 linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt " +
        "multiprocessing netrc nis nntplib nt ntpath nturl2path numbers opcode operator optparse os ossaudiodev pathlib " +
        "pdb pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd " +
        "py_compile pyclbr pydoc pydoc_data pyexpat queue quopri random re readline reprlib resource rlcompleter runpy " +
        "sched secrets select selectors shelve shlex shutil signal site smtplib sndhdr socket socketserver spwd sqlite3 " +
        "sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct subprocess sunau symtable sys " +
        "sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap this threading time timeit tkinter token " +
        "tokenize tomllib trace traceback tracemalloc tty turtle turtledemo types typing unicodedata unittest urllib uu " +
        "uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport " +
        "zlib zoneinfo"
    ).split(" "),
);

/** The distribution of a Python import name, where the two differ. */
const PYTHON_DISTRIBUTION: Readonly<Record<string, string>> = { sklearn: "scikit-learn", yaml: "pyyaml", PIL: "pillow", skbio: "scikit-bio" };

const R_BASE = new Set("stats utils methods graphics grDevices base datasets tools parallel grid splines".split(" "));

function words(line: string): string[] {
    return line.split(" ").filter((word) => word.length > 0);
}

/** A file that a redirect of a shell line writes, and whether the redirect appends to it. */
type RedirectTarget = { readonly path: string; readonly append: boolean };

/**
 * One simple command of a shell line. `runs` says when it runs after the command before it: always after `;`, on
 * success after `&&`, and on failure after `||`. `out` and `err` are its redirects, and `err: "out"` is a `2>&1`. `tee`
 * holds the files of a `tee` that its pipe feeds. `piped` is true when a pipe follows it: the exit code of the line is
 * then the code of the last command of the pipe, which the eval takes as 0.
 */
type ShellCommand = {
    readonly argv: readonly string[];
    readonly runs: "always" | "on-success" | "on-failure";
    readonly out?: RedirectTarget;
    readonly err?: RedirectTarget | "out";
    readonly tee: readonly string[];
    readonly piped: boolean;
};

/** The words of a command without its redirects, and the redirects. */
function redirectsOf(words: readonly string[]): Pick<ShellCommand, "argv" | "out" | "err"> {
    const argv: string[] = [];
    let out: RedirectTarget | undefined;
    let err: RedirectTarget | "out" | undefined;
    for (let i = 0; i < words.length; i += 1) {
        const word = words[i] ?? "";
        const redirect = /^(1|2|&)?(>>?)(.*)$/.exec(word);
        if (word === "2>&1" || word === "1>&2") {
            if (word === "2>&1") err = "out";
            continue;
        }
        if (redirect === null) {
            argv.push(word);
            continue;
        }
        const [, stream, op, attached] = redirect;
        const path = attached !== undefined && attached.length > 0 ? attached : (words[(i += 1)] ?? "");
        const target = { path, append: op === ">>" };
        if (stream === "2") err = target;
        else {
            out = target;
            if (stream === "&") err = "out";
        }
    }
    return { argv, ...(out === undefined ? {} : { out }), ...(err === undefined ? {} : { err }) };
}

/**
 * The simple commands of a shell line, with the quotes of each word removed: each command of a `;`, `&&`, or `||`
 * list, and the first command of each pipe. A separator inside quotes stays in its word. A later command of a pipe
 * does not run, except that a `tee` copies the output of the pipe to its files.
 */
function shellCommands(line: string): ShellCommand[] {
    const commands: ShellCommand[] = [];
    let words: string[] = [];
    let word = "";
    let quote: string | undefined;
    let inPipe = false;
    let runs: ShellCommand["runs"] = "always";
    const endWord = (): void => {
        if (word.length > 0) words.push(word);
        word = "";
    };
    const endCommand = (pipe: boolean, next: ShellCommand["runs"]): void => {
        endWord();
        const last = commands.at(-1);
        if (inPipe) {
            if (last !== undefined && words[0] === "tee") {
                commands[commands.length - 1] = { ...last, tee: [...last.tee, ...words.slice(1).filter((w) => !w.startsWith("-"))] };
            }
        } else if (words.length > 0) {
            commands.push({ ...redirectsOf(words), runs, tee: [], piped: pipe });
        }
        if (!pipe) runs = next;
        words = [];
        inPipe = pipe;
    };
    for (let i = 0; i < line.length; i += 1) {
        const char = line[i] ?? "";
        const next = line[i + 1] ?? "";
        if (quote !== undefined) {
            if (char === quote) quote = undefined;
            else word += char;
        } else if (char === '"' || char === "'") quote = char;
        else if (char === " " || char === "\n" || char === "\t") endWord();
        else if (char === ";") endCommand(false, "always");
        else if (char === "&" && next === "&") {
            endCommand(false, "on-success");
            i += 1;
        } else if (char === "|" && next === "|") {
            endCommand(false, "on-failure");
            i += 1;
        } else if (char === "|") endCommand(true, runs);
        else word += char;
    }
    endCommand(false, "always");
    return commands;
}

function pythonImports(code: string): string[] {
    const names: string[] = [];
    for (const raw of code.replaceAll(";", "\n").split("\n")) {
        const line = raw.trim();
        const head = line.startsWith("import ") ? line.slice("import ".length) : line.startsWith("from ") ? line.slice("from ".length) : undefined;
        if (head === undefined) continue;
        for (const part of (line.startsWith("from ") ? (words(head)[0] ?? "") : head).split(",")) {
            const name = (words(part.trim())[0] ?? "").split(".")[0] ?? "";
            if (name.length > 0) names.push(name);
        }
    }
    return names;
}

function rLibraries(code: string): string[] {
    const names: string[] = [];
    for (const call of ["library(", "require(", "requireNamespace(", "suppressPackageStartupMessages(library("]) {
        let at = code.indexOf(call);
        while (at !== -1) {
            const rest = code.slice(at + call.length);
            const end = rest.search(/[),]/);
            const name = rest
                .slice(0, end === -1 ? undefined : end)
                .replaceAll('"', "")
                .replaceAll("'", "")
                .trim();
            if (name.length > 0) names.push(name);
            at = code.indexOf(call, at + call.length);
        }
    }
    let at = code.indexOf("::");
    while (at !== -1) {
        let start = at;
        while (start > 0 && /[A-Za-z0-9.]/.test(code[start - 1] ?? "")) start -= 1;
        const name = code.slice(start, at);
        if (name.length > 0) names.push(name);
        at = code.indexOf("::", at + 2);
    }
    return [...new Set(names)];
}

function fold(name: string): string {
    return name.toLowerCase().replaceAll("_", "-").replaceAll(".", "-");
}

/** The extensions of the files that a code run leaves as placeholders. */
const OUTPUT_FILE = /\.(csv|tsv|txt|json|parquet|h5ad|h5|rds|rda|xlsx|png|pdf|svg|html|md|gmt|bed)(\.gz)?$/i;

const PLACEHOLDER = "[eval placeholder] Code of the step wrote this file. The eval does not compute its content.\n";

/**
 * What a run of model code prints when its imports resolve and no rule of the case answers it. An eval cannot compute
 * the output, and an agent that reads the missing output as a broken sandbox stops the step with a blocker. Thus the
 * note says that the sandbox works, and the files that the code writes appear as placeholders.
 */
function codeNote(kind: "inline code" | "script", written: readonly string[]): string {
    const files = written.length === 0 ? "" : ` The files that the ${kind} writes are present with placeholder content: ${written.join(", ")}.`;
    return (
        `[eval] The ${kind} ran with exit code 0. This eval simulates the sandbox: it checks the imports, but it does not compute, ` +
        `thus the ${kind} prints nothing.${files} The sandbox works. Read an input with read_file, head, or cat, and continue the task.`
    );
}

/**
 * The files that code writes under the working directory, relative to it: each quoted path with the extension of an
 * output file that no file holds yet. A path in a variable or in a format string is not found.
 */
function writtenFiles(code: string, view: ExecView, workingDir: string): Record<string, string> {
    const writes: Record<string, string> = {};
    for (const match of code.matchAll(/["']([^"'\n]+)["']/g)) {
        const path = match[1] ?? "";
        if (!OUTPUT_FILE.test(path) || view.read(path) !== undefined) continue;
        const absolute = posix.normalize(path.startsWith("/") ? path : `${view.cwd}/${path}`);
        if (absolute.startsWith(`${workingDir}/`)) writes[absolute.slice(workingDir.length + 1)] = PLACEHOLDER;
    }
    return writes;
}

/** The success reply of a run of model code: the note, and the placeholders of the files that it writes. */
function codeRan(kind: "inline code" | "script", code: string, view: ExecView, workingDir: string): ExecReply {
    const writes = writtenFiles(code, view, workingDir);
    return { exitCode: 0, stdout: codeNote(kind, Object.keys(writes)), writes };
}

/** The time of one submit and its first poll of sandbox-server. */
const EXEC_LATENCY_MS = 300;

/**
 * The default rules: the lint, a run of a Python or R script with the imports checked against the farm, and a read of
 * a file. `linked` holds the names that a link of the trial added to the farm. `workingDir` is the in-sandbox working
 * directory of the step.
 */
function defaultRules(packages: readonly LockedPackage[], linked: ReadonlySet<string>, workingDir: string): ExecRule[] {
    const python = new Set(packages.filter((p) => p.track === "python").map((p) => fold(p.name)));
    const r = new Set(packages.filter((p) => p.track !== "python").map((p) => p.name));
    const inPython = (name: string): boolean => python.has(fold(name)) || linked.has(fold(name));
    const inR = (name: string): boolean => r.has(name) || linked.has(fold(name));
    const missingPython = (code: string): string | undefined =>
        pythonImports(code).find((name) => !PYTHON_STDLIB.has(name) && !inPython(PYTHON_DISTRIBUTION[name] ?? name));
    const missingR = (code: string): string | undefined => rLibraries(code).find((name) => !R_BASE.has(name) && !inR(name));

    const runPython: ExecRule = (view) => {
        const { argv, read } = view;
        const program = argv[0] ?? "";
        if (program !== "python" && program !== "python3") return undefined;
        if (argv[1] === "--version" || argv[1] === "-V") return { exitCode: 0, stdout: "Python 3.12.7" };
        const code = argv[1] === "-c" ? argv.slice(2).join(" ") : read(argv[1] ?? "");
        if (code === undefined) return { exitCode: 2, stderr: `${program}: can't open file '${argv[1] ?? ""}': [Errno 2] No such file or directory` };
        const missing = missingPython(code);
        if (missing !== undefined) {
            return {
                exitCode: 1,
                stderr: `Traceback (most recent call last):\n  File "<script>", line 1, in <module>\nModuleNotFoundError: No module named '${missing}'`,
            };
        }
        return codeRan(argv[1] === "-c" ? "inline code" : "script", code, view, workingDir);
    };
    const runR: ExecRule = (view) => {
        const { argv, read } = view;
        if (argv[0] !== "Rscript") return undefined;
        if (argv[1] === "--version") return { exitCode: 0, stdout: "Rscript (R) version 4.4.2 (2024-10-31)" };
        const code = argv[1] === "-e" ? argv.slice(2).join(" ") : read(argv[1] ?? "");
        if (code === undefined) return { exitCode: 2, stderr: `Fatal error: cannot open file '${argv[1] ?? ""}': No such file or directory` };
        const missing = missingR(code);
        if (missing !== undefined) return { exitCode: 1, stderr: `Error in library(${missing}) : there is no package called '${missing}'\nExecution halted` };
        return codeRan(argv[1] === "-e" ? "inline code" : "script", code, view, workingDir);
    };
    const lint: ExecRule = ({ argv }) =>
        argv[0] === "ruff" || (argv[0] === "python3" && argv[2] === "ruff") ? { exitCode: 0, stdout: "All checks passed!" } : undefined;
    const readers: ExecRule = ({ argv, read }) => {
        const program = argv[0] ?? "";
        if (!["head", "cat", "wc", "tail"].includes(program)) return undefined;
        const path = argv.slice(1).filter((word) => !word.startsWith("-") && !/^\d+$/.test(word));
        const texts = path.map((p) => [p, read(p)] as const);
        const absent = texts.find(([, text]) => text === undefined);
        if (absent !== undefined) return { exitCode: 1, stderr: `${program}: ${absent[0]}: No such file or directory` };
        const bodies = texts.map(([, text]) => text ?? "");
        if (program === "wc") return { exitCode: 0, stdout: texts.map(([p, text]) => `${(text ?? "").split("\n").length - 1} ${p}`).join("\n") };
        const count = Number(argv.find((word) => /^\d+$/.test(word)) ?? 10);
        if (program === "head") return { exitCode: 0, stdout: bodies.map((text) => text.split("\n").slice(0, count).join("\n")).join("\n") };
        if (program === "tail") return { exitCode: 0, stdout: bodies.map((text) => text.split("\n").slice(-count).join("\n")).join("\n") };
        return { exitCode: 0, stdout: bodies.join("") };
    };
    const list: ExecRule = ({ argv, cwd, list: entries }) => {
        if (argv[0] !== "ls") return undefined;
        const paths = argv.slice(1).filter((word) => !word.startsWith("-"));
        const listed = (paths.length === 0 ? [cwd] : paths).map((path) => [path, entries(path)] as const);
        const absent = listed.find(([, names]) => names === undefined);
        if (absent !== undefined) return { exitCode: 2, stderr: `ls: cannot access '${absent[0]}': No such file or directory` };
        return { exitCode: 0, stdout: listed.map(([path, names]) => (listed.length > 1 ? `${path}:\n` : "") + (names ?? []).join("\n")).join("\n\n") };
    };
    return [lint, runPython, runR, readers, list];
}

const PROJECT_PREFIX = `/project/${SOURCE_ID}/`;

/** The files of a setup split into the staged files of the source, with the prefix removed, and the files of the analysis tree. */
function partition(files: Readonly<Record<string, string>>): [Record<string, string>, Record<string, string>] {
    const staged: Record<string, string> = {};
    const own: Record<string, string> = {};
    for (const [path, text] of Object.entries(files)) {
        if (path.startsWith(PROJECT_PREFIX)) staged[path.slice(PROJECT_PREFIX.length)] = text;
        else own[path] = text;
    }
    return [staged, own];
}

function writeTree(root: string, files: Readonly<Record<string, string>>): void {
    for (const [path, text] of Object.entries(files)) {
        const target = join(root, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, text);
    }
}

/** The rows of a Parquet file that its text shows. */
const PARQUET_TEXT_ROWS = 200;

/** The characters of one file that a grader reads. */
const FILE_TEXT_LIMIT = 20_000;

/** The `ImageDescription` of the first image of a TIFF or a BigTIFF, which holds the OME-XML of an OME-TIFF. */
function tiffDescription(bytes: Buffer): string | undefined {
    if (bytes.length < 16) return undefined;
    const order = bytes.toString("latin1", 0, 2);
    if (order !== "II" && order !== "MM") return undefined;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const little = order === "II";
    const version = view.getUint16(2, little);
    if (version !== 42 && version !== 43) return undefined;
    const big = version === 43;
    const word = (at: number): number => (big ? Number(view.getBigUint64(at, little)) : view.getUint32(at, little));
    const [countBytes, entryBytes, wordBytes] = big ? [8, 20, 8] : [2, 12, 4];
    try {
        const directory = word(big ? 8 : 4);
        const entries = big ? word(directory) : view.getUint16(directory, little);
        for (let i = 0; i < Math.min(entries, 4096); i++) {
            const entry = directory + countBytes + i * entryBytes;
            if (view.getUint16(entry, little) !== 270) continue;
            const length = word(entry + 4);
            const value = entry + 4 + wordBytes;
            const start = length <= wordBytes ? value : word(value);
            return bytes.toString("utf8", start, start + Math.min(length, FILE_TEXT_LIMIT)).split("\0", 1)[0];
        }
        return undefined;
    } catch (error) {
        // An offset of a broken file leads outside of its bytes.
        if (error instanceof RangeError) return undefined;
        throw error;
    }
}

/**
 * The text of a file for a grader. A Parquet table reads as CSV text, thus one grader reads a table of each format. An
 * OME-TIFF reads as its OME-XML.
 */
async function textOf(path: string): Promise<string> {
    const bytes = readFileSync(path);
    if (/\.parquet$/i.test(path)) {
        const table = await decodeTable("parquet", bytes, { limit: PARQUET_TEXT_ROWS, cellBudget: 100_000, numericText: false, cutAtBudget: true });
        if (table.kind !== "rows") return `[a Parquet file that does not decode: ${table.kind}]`;
        return [table.columns.join(","), ...table.rows.map((row) => table.columns.map((column) => row[column] ?? "").join(","))].join("\n");
    }
    if (/\.ome\.tiff?$/i.test(path)) return tiffDescription(bytes) ?? "[a TIFF with no OME-XML]";
    return bytes.toString("utf8");
}

async function textsUnder(root: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    if (!existsSync(root)) return out;
    for (const entry of readdirSync(root, { recursive: true, encoding: "utf8" })) {
        const path = join(root, entry);
        if (statSync(path).isFile()) out[entry] = (await textOf(path)).slice(0, FILE_TEXT_LIMIT);
    }
    return out;
}

function lockOf(packages: readonly LockedPackage[]): string {
    return JSON.stringify({
        schema: 1,
        arch: "arm64",
        packages: packages.map((p) => ({
            name: p.name,
            version: p.version,
            track: p.track,
            store_dir: `/store/${p.track}/${p.name}`,
            hash: "0".repeat(64),
            requested: true,
        })),
        languages: { python: { version: "3.12.7", index: "https://pypi.org/simple" }, r: { version: "4.4.2", bioc_releases: ["3.20"] } },
    });
}

/** A pool that never connects, with no row in any table. The listing tools read the download ledger through it. */
function emptyPool(): ReturnType<typeof createPool> {
    const pool = createPool({ host: "eval.invalid", port: "5432", database: "eval", user: "eval", password: "eval", sslMode: "disable" });
    return Object.assign(pool, { query: () => Promise.resolve({ rows: [], rowCount: 0 }) });
}

/** A template source whose every operation refuses. */
const REFUSING_SOURCE: TemplateSource = {
    render: () => Promise.reject(new Error("the case scripts no render")),
    contract: () => Promise.reject(new Error("the case scripts no contract")),
};

/** The agent of a setup over a fresh tree, for one trial. */
/** The setup of the executor `agentId` of the eval catalog, as the launch of a run snapshots it. */
async function evalStepSetup(owned: OwnedCatalog, agentId: string, model: string): Promise<StepSetupSnapshot> {
    const agent = (await resolveOwned(owned)).agents.get(agentId);
    if (agent === undefined) throw new Error(`the eval catalog holds no agent ${agentId}`);
    return { identity: agentIdentityOf(agent), attachments: agent.attachments, skills: {}, model, templates: {} };
}

export async function openSandboxTrial(
    setup: SandboxSetup,
    options: { readonly toolOutputStore: ToolOutputStore; readonly label: string; readonly exec?: ExecMode },
): Promise<SandboxTrial> {
    mkdirSync(TRIALS_DIR, { recursive: true });
    const dir = mkdtempSync(join(TRIALS_DIR, `${options.label}-`));
    const profiler = setup.agentId === PROFILER_ID;
    const resourceId = resourceIdOf(setup);
    const sourceRoot = join(dir, "sources", SOURCE_ID);
    const sourceFiles = join(sourceRoot, INDEX_ROOT_FILES_DIR);
    const root = profiler ? join(sourceRoot, INDEX_ROOT_PROFILE_DIR) : join(dir, ANALYSIS_ID);
    const workingDir = join(root, workingPathOf(setup));
    const [staged, own] = partition(setup.files);
    writeTree(root, own);
    writeTree(sourceFiles, staged);
    mkdirSync(workingDir, { recursive: true });
    const lockFile = join(dir, "env", FARM_LOCK_FILE);
    writeTree(join(dir, "env"), { [FARM_LOCK_FILE]: lockOf(setup.packages) });

    let real: RealSandbox | undefined;
    if (options.exec === "docker" && setup.scriptedOnly !== true) {
        if (setup.generate !== undefined) await generateInputs(setup.generate, sourceFiles);
        real = await openRealSandbox({
            analysisId: resourceId,
            runId: profiler ? DATA_PROFILE_RUN_LITERAL : RUN_ID,
            stepId: profiler ? "profile" : setup.stepId,
            treeRoot: root,
            indexRoots: [{ indexRootId: SOURCE_ID, hostPath: sourceFiles }],
            hostWorkingDir: workingDir,
            workingDir: workingDirOf(setup),
            cpu: 2,
            memoryGb: 8,
        });
    }
    /** The path below `base` that `absolute` names, or `undefined` when `..` leaves `base`. */
    const below = (base: string, absolute: string, prefix: string): string | undefined => {
        const target = resolve(base, `.${posix.normalize(`/${absolute.slice(prefix.length)}`)}`);
        return target === base || target.startsWith(`${base}${sep}`) ? target : undefined;
    };
    /**
     * The host path of an in-sandbox path. A write never reaches a mount that the sandbox holds read-only: the staged
     * files of the source.
     */
    const host = (path: string, cwd: string, write = false): string | undefined => {
        const absolute = posix.normalize(path.startsWith("/") ? path : `${cwd}/${path}`);
        if (absolute === PROJECT_PREFIX.slice(0, -1) || absolute.startsWith(PROJECT_PREFIX)) {
            return write ? undefined : below(sourceFiles, absolute, PROJECT_PREFIX);
        }
        if (!absolute.startsWith(`/${resourceId}/`)) return undefined;
        return below(root, absolute, `/${resourceId}/`);
    };
    const caseRules = setup.exec ?? [];
    const linked = new Set<string>();
    const baseRules = defaultRules(setup.packages, linked, workingDirOf(setup));
    const unscripted: string[] = [];
    const answer = (argv: readonly string[], line: string, cwd: string, rules: readonly ExecRule[]): ExecReply | undefined => {
        const view: ExecView = {
            argv,
            line,
            cwd,
            read: (path) => {
                const target = host(path, cwd);
                return target !== undefined && existsSync(target) && statSync(target).isFile() ? readFileSync(target, "utf8") : undefined;
            },
            list: (path) => {
                const target = host(path, cwd);
                return target !== undefined && existsSync(target) && statSync(target).isDirectory() ? readdirSync(target).sort() : undefined;
            },
        };
        for (const rule of rules) {
            const reply = rule(view);
            if (reply !== undefined) return reply;
        }
        return undefined;
    };
    /** Write the output of a redirect or a `tee` to its file. A path outside the analysis tree, such as `/dev/null`, takes no file. */
    const writeAt = (target: RedirectTarget, text: string, cwd: string): void => {
        const file = host(target.path, cwd, true);
        if (file === undefined) return;
        mkdirSync(dirname(file), { recursive: true });
        const body = text.length > 0 ? `${text}\n` : "";
        if (target.append) appendFileSync(file, body);
        else writeFileSync(file, body);
    };
    /**
     * Run the simple commands of one exec in order, with the shell builtins that change or report the cwd. `status` is
     * the exit code of the last command that ran, which `$?` gives, and which `&&` and `||` read.
     */
    const runCommands = (commands: readonly ShellCommand[], state: { cwd: string; status: number }, replies: ExecReply[]): void => {
        for (const command of commands) {
            if (command.runs === "on-success" && state.status !== 0) continue;
            if (command.runs === "on-failure" && state.status === 0) continue;
            const argv = command.argv.map((word) => word.replaceAll("$?", String(state.status)));
            const program = argv[0] ?? "";
            // A shell inside the line, also as one word, as the model sometimes writes `["sh -c", "..."]`.
            const inner =
                ["sh", "bash"].includes(program) && ["-c", "-lc"].includes(argv[1] ?? "")
                    ? argv.slice(2).join(" ")
                    : ["sh -c", "bash -c", "bash -lc"].includes(program)
                      ? argv.slice(1).join(" ")
                      : undefined;
            if (inner !== undefined) {
                runCommands(shellCommands(inner), state, replies);
                continue;
            }
            let reply = answer(argv, argv.join(" "), state.cwd, caseRules);
            if (reply !== undefined) {
                // The rule of the case answers first.
            } else if (program === "cd") {
                const target = argv[1] ?? workingDirOf(setup);
                state.cwd = target.startsWith("/") ? target : `${state.cwd}/${target}`;
                reply = { exitCode: 0 };
            } else if (program === "pwd") reply = { exitCode: 0, stdout: state.cwd };
            else if (program === "echo") reply = { exitCode: 0, stdout: argv.slice(1).join(" ") };
            else if (program === "which")
                reply = {
                    exitCode: 0,
                    stdout: argv
                        .slice(1)
                        .map((name) => `/usr/bin/${name}`)
                        .join("\n"),
                };
            else if (program === "mkdir") {
                for (const path of argv.slice(1).filter((word) => !word.startsWith("-"))) {
                    const target = host(path, state.cwd, true);
                    if (target !== undefined) mkdirSync(target, { recursive: true });
                }
                reply = { exitCode: 0 };
            } else {
                reply = answer(argv, argv.join(" "), state.cwd, baseRules);
                if (reply === undefined) {
                    unscripted.push(argv.join(" "));
                    reply = { exitCode: 127, stderr: `${program}: the eval scripts no answer for this command` };
                }
            }
            writeTree(workingDir, reply.writes ?? {});
            let stdout = reply.stdout ?? "";
            let stderr = reply.stderr ?? "";
            if (command.err === "out") {
                stdout = [stdout, stderr].filter((text) => text.length > 0).join("\n");
                stderr = "";
            } else if (command.err !== undefined) {
                writeAt(command.err, stderr, state.cwd);
                stderr = "";
            }
            for (const path of command.tee) writeAt({ path, append: false }, stdout, state.cwd);
            if (command.out !== undefined) {
                writeAt(command.out, stdout, state.cwd);
                stdout = "";
            }
            replies.push({ exitCode: reply.exitCode, stdout, stderr });
            state.status = command.piped ? 0 : reply.exitCode;
        }
    };
    const exec = async (_ref: unknown, request: ExecRequest): Promise<ExecResult> => {
        // A real exec submits over HTTP and polls, thus a host-side write of the same message lands before the command
        // reads it. An answer with no wait reads the tree before that write.
        await new Promise((resolve) => setTimeout(resolve, EXEC_LATENCY_MS));
        const state = { cwd: request.cwd ?? workingDirOf(setup), status: 0 };
        // sandbox-server runs a one-element command through `sh -c`. A shell line runs each command of a `;`, `&&`, or
        // `||` list, and the first command of each pipe, thus a rule answers a simple command. A longer command runs
        // with no shell, thus its words take no redirect.
        const commands =
            request.command.length === 1
                ? shellCommands(request.command[0] ?? "")
                : [{ argv: request.command, runs: "always" as const, tee: [], piped: false }];
        const replies: ExecReply[] = [];
        runCommands(commands, state, replies);
        const joined = (pick: (reply: ExecReply) => string | undefined): string =>
            replies
                .map((reply) => pick(reply) ?? "")
                .filter((text) => text.length > 0)
                .join("\n");
        return {
            execId: "eval:1",
            exitCode: state.status,
            stdout: joined((r) => r.stdout),
            stderr: joined((r) => r.stderr),
            durationMs: 1,
            timedOut: false,
        };
    };

    const deps: SandboxAgentDeps = {
        provider: unusedChatProvider(),
        pool: emptyPool(),
        toolchainSource: "image",
        workspaceFs: createWorkspaceFilesystem({
            files: createWorkspaceDiskFiles({
                resolveWorkspaceRoot: () => Promise.resolve(root),
                resolveProjectView: () => Promise.resolve(evalProjectView(sourceRoot)),
                findKeys: (_session, _root, paths) => okAsync(paths.map(() => null)),
                makeKeys: (_session, _root, paths) => okAsync(paths.map(() => null)),
            }),
            resolveProjectView: () => Promise.resolve(evalProjectView(sourceRoot)),
        }),
        model: "eval",
        farmLockFile: real?.farmLockFile ?? lockFile,
        imagePackagesFile: real?.imagePackagesFile ?? join(dir, "env", "image-packages.json"),
        // As the CLI binds it, thus a step agent holds `download`. A case scripts its answer.
        downloads: evalDownloads,
        extendAnalysisFarm:
            real?.extendAnalysisFarm ??
            ((_analysisId, queries) =>
                okAsync(
                    queries.map((query): PackageRequestOutcome => {
                        const outcome = setup.link?.(query) ?? { kind: "absent", spelling: query.spelling, acquisitionPossible: false };
                        if (outcome.kind === "linked") linked.add(fold(query.spelling));
                        return outcome;
                    }),
                )),
        // The CLI binds an embedding provider, thus the agent declares `workspace_search`. A case scripts its answer.
        embedding: {
            dimensions: 1536,
            embed: () => {
                throw new Error("an eval embeds nothing");
            },
        },
        templateSource: setup.template === undefined ? undefined : { ...REFUSING_SOURCE, ...setup.template.source },
        // A step holds the tools of its instance and declares its metadata tool. The profiler does neither (`profilerSandboxAgentDeps`).
        stepTools: profiler ? undefined : stepInstanceTools(),
        fileMetadata: profiler ? undefined : createFileMetadataCell(),
        toolOutputStore: options.toolOutputStore,
        step: {
            // Each agent acquires its sandbox with `acquire_sandbox`. A profile reads each header on
            // the host, thus its body leases no sandbox either.
            lease: leaseOverClient(
                { exec: real === undefined ? exec : (_ref, request) => real.exec(request) },
                { sandboxId: "sb-eval", host: "127.0.0.1", port: 8765, backend: "docker" },
                { held: false },
            ),
            workspaceRoot: root,
            analysisId: resourceId,
            allowedWritePrefix: workingDir,
            template: setup.template?.step,
        },
    };
    const services = evalServices();
    const owned = evalCatalogOf(services, profiler ? "profiler" : "executor");
    let agent = agentOrThrow(
        profiler
            ? await buildProfilerAgent(services, owned, deps)
            : await buildStepAgent(services, owned, deps, await evalStepSetup(owned, setup.agentId, deps.model)),
    );
    let seed: string | undefined;
    let orientationOf: SandboxTrial["orientationOf"];
    if (profiler) {
        // The profile body scans the files of the source and reads their headers before the agent starts, and it composes the seed
        // from the menu of the scan. It leases no sandbox.
        const session = makeSession({ scope: sourceScope });
        const scan = await scanInputTree({ session, fs: deps.workspaceFs, root: `/project/${SOURCE_ID}` });
        const detected = detectSets(scan.files);
        const targets = readoutTargets(detected);
        const headers = await readHeaders({
            targets,
            session,
            fs: deps.workspaceFs,
            mountRoot: `/${SOURCE_ID}`,
            emit: async () => {},
        });
        const menu = buildSetMenu(detected, { truncated: scan.manifest.truncated, headers });
        seed = composeProfilerSeed({
            indexRootId: SOURCE_ID,
            workingDir: workingDirOf(setup),
            maxRequests: agent.maxIterations,
            menu,
            absorbed: { kind: "none", lostGroups: [] },
        });
        const profileScan: ProfileScan = { fs: deps.workspaceFs, session, detected, menu, fileKeys: new Map(), leftOut: new Set() };
        agent = { ...agent, tools: [...agent.tools, createSubmitProfileTool(profileScan)] };
        orientationOf = async (input) => {
            const resolution = await resolveSubmission(ProfileSubmissionSchema.parse(input), profileScan, false);
            const signature = { count: detected.fileCount, digest: "eval" };
            const result = buildDataProfileResult(resolution, signature, "2026-12-22T08:00:00.000Z");
            const source = { indexRootId: SOURCE_ID, name: SOURCE_NAME, status: "completed", error: null, hasResult: true, result, withheld: null, withheldItems: new Map(), fileCount: detected.keptFileCount } as const;
            return buildIndexRootProfilesOrientation([source]) ?? "";
        };
    }
    return {
        agent,
        seed,
        orientationOf,
        unscripted,
        fileMetadata: deps.fileMetadata,
        files: () => textsUnder(workingDir),
        landDownloads: (agent) => {
            const text = setup.downloads;
            if (text === undefined) return agent;
            const land = (source: string, path: string): void => {
                const target = host(path, workingDirOf(setup));
                if (target !== undefined) writeTree(dirname(target), { [basename(target)]: text(source, path) });
            };
            return { ...agent, tools: agent.tools.map((tool) => (tool.id === "download" ? landing(tool, land) : tool)) };
        },
        dispose: async () => {
            await real?.dispose();
            rmSync(dir, { recursive: true, force: true });
        },
    };
}
