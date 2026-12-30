import {
    confirm as clackConfirm,
    isCancel,
    password as clackPassword,
    select as clackSelect,
    spinner as clackSpinner,
    text as clackText,
} from "@clack/prompts";

import { visibleText } from "./env.ts";
import { shutdown } from "./shutdown.ts";

// CLI-boundary helpers shared by the text command actions: print-and-exit on fatal errors,
// and an interactive y/N confirm (via @clack/prompts). They live in lib/ (infrastructure)
// rather than src/cli/ (the command registry) and stay decoupled from any domain — `dieOn`
// is typed structurally so it never has to import `DbError`. The prompts here serve the
// line-based text commands only; the opentui TUI owns the terminal separately (see below).

/**
 * A live clack spinner, as the type a function takes when a caller hands its spinner down.
 *
 * `@clack/prompts` exports the `spinner` factory but no name for what it returns, so a caller that
 * narrates a long wait inside a helper has to spell the `ReturnType` out. That name belongs here,
 * beside the other prompt helpers, because this file is the one place the repository speaks to
 * `@clack/prompts` for the text commands — a second spelling elsewhere is the same type wearing a
 * different name, and nothing keeps the two agreeing.
 *
 * A module that builds a spinner and keeps it inside one function needs nothing from here.
 */
export type Spinner = ReturnType<typeof clackSpinner>;

/** Print `message` (with an optional cause) to stderr and exit non-zero — a fatal CLI bail-out. */
export function fail(message: string, cause?: unknown): never {
    console.error(message, cause ?? "");
    process.exit(1);
}

/**
 * POST-WORK failure exit: print `message` to stderr, then exit non-zero VIA the
 * shutdown path so every registered `onShutdown` hook runs first. Its counterpart
 * {@link fail} is the PRE-FLIGHT bail-out — a bare `process.exit(1)` for the boundary
 * where nothing is pending yet, which by design SKIPS the shutdown hooks. Reach for
 * this once work with pending effects has run: a failed analysis run must flush its
 * signed provenance document (the `prov.run_completed`/`prov.file_written` events still
 * in the recorder's pending flush, drained by `onShutdown(flushProvenanceAsync)`) before
 * the process dies — exiting via `fail()` there would race or skip that flush and lose
 * the very record the flush exists to guarantee. Mirrors `fail`'s stderr shape exactly
 * (message + its empty cause slot) so the two exits read identically.
 */
export function failViaShutdown(message: string): Promise<never> {
    console.error(message, "");
    return shutdown(1);
}

/**
 * Error branch for `Result.match` at a CLI entry point: prints `<message>: <error.type>`
 * with the cause, then exits non-zero. Pairs with an identity success branch —
 * `const rows = listAnchors().match((a) => a, dieOn("Failed to list anchors"))` — so
 * neverthrow's must-use rule still sees the Result consumed. Typed against any
 * `{ type, cause }` so it works with `DbError` without coupling lib/ to db/.
 */
export function dieOn(message: string): (error: { type: string; cause?: unknown }) => never {
    return (error) => fail(`${message}: ${error.type}`, error.cause);
}

/**
 * Whether stdin is an interactive terminal. The type says `boolean`, but a piped or closed stdin has no
 * `isTTY` property at run time, so the read normalizes `undefined` to `false`. The property is read at
 * each call, because a test redefines it.
 */
export function stdinIsTTY(): boolean {
    // oxlint-disable-next-line typescript/no-unnecessary-boolean-literal-compare -- the type is `boolean`, but a piped stdin has no `isTTY` at run time, and `=== true` is what turns `undefined` into `false`
    return process.stdin.isTTY === true;
}

/** Whether stdout is an interactive terminal, thus a person sees the output. It normalizes `undefined` as {@link stdinIsTTY} does. */
export function stdoutIsTTY(): boolean {
    // oxlint-disable-next-line typescript/no-unnecessary-boolean-literal-compare -- the type is `boolean`, but a piped stdout has no `isTTY` at run time, and `=== true` is what turns `undefined` into `false`
    return process.stdout.isTTY === true;
}

/**
 * PRE-FLIGHT bail-out unless stdin is an interactive terminal. Every opentui
 * launcher calls this before doing ANY other work: the TUI renders into the
 * alternate screen and cannot function on a pipe, so a headless invocation (a
 * script, CI, or the agent's `run_inflexa` subprocess, whose stdin is ignored by
 * design) must exit with a clear error instead of painting into a pipe nobody is
 * reading. Guarding at the launcher entry — not inside the render shim — matters
 * because a launcher may create state before its first frame (`inflexa new`
 * creates the analysis during target resolution); failing later would leave that
 * state behind with nothing to show for it.
 */
export function requireInteractiveTerminal(surface: string): void {
    if (!process.stdin.isTTY) fail(`${surface} opens an interactive terminal UI, which needs a TTY — run it from an interactive shell.`);
}

/**
 * Interactive y/N confirmation for the text commands. On a TTY it is a clack prompt; with a
 * non-interactive stdin (pipe / heredoc / CI) it falls back to a line read so a scripted
 * `echo y | inflexa …` is still honored. Returns false on No, on cancel (Ctrl-C / Esc), and on
 * empty input / EOF (e.g. `</dev/null`) — genuine silence never proceeds. Text-command layer
 * ONLY — never call this from the opentui TUI, which owns the terminal in alternate-screen
 * mode and cannot share it with clack.
 */
export async function confirm(question: string): Promise<boolean> {
    if (process.stdin.isTTY) {
        const answer = await clackConfirm({ message: question, initialValue: false });
        return !isCancel(answer) && answer;
    }

    // Non-interactive stdin: clack reads raw keypresses and can't run headless, but a piped
    // answer is an explicit instruction, so honor it. Drain stdin to EOF rather than using
    // readline's question(), which hangs on an already-closed stream under Bun; an empty read
    // (EOF / </dev/null) declines, so a destructive op never proceeds on silence.
    const chunks: Buffer[] = [];
    // Node types the stdin iterator as `any`. Without `setEncoding`, which nothing here calls, it yields Buffers.
    const input: AsyncIterable<Buffer> = process.stdin;
    for await (const chunk of input) chunks.push(Buffer.from(chunk));
    const answer = Buffer.concat(chunks).toString().trim().toLowerCase();
    return answer === "y" || answer === "yes";
}

/**
 * Interactive free-text prompt for the text commands (e.g. an analysis name). Optionally
 * validates as the user types — `validate` returns an error string to re-ask, or `undefined`
 * when the value is acceptable. TTY-only: a selection/typed value cannot be obtained
 * headless, so a non-interactive stdin fails fast (the caller should supply the value as an
 * argument). Cancelling (Ctrl-C / Esc) aborts the command. Text-command layer ONLY — never
 * from the opentui TUI, which owns the terminal in alternate-screen mode.
 */
export async function promptText(
    message: string,
    opts?: {
        validate?: (value: string) => string | undefined;
        /** Visual hint shown when the field is empty. */
        placeholder?: string;
        /** Fallback returned when the user submits empty input (press Enter to accept). */
        defaultValue?: string;
    },
): Promise<string> {
    if (!process.stdin.isTTY) fail(`${message}: a value is required, but stdin is not interactive — pass it as an argument.`);
    const validate = opts?.validate;
    const answer = await clackText({
        message,
        placeholder: opts?.placeholder,
        defaultValue: opts?.defaultValue,
        validate: validate ? (v) => validate(v ?? "") : undefined,
    });
    if (isCancel(answer)) fail("Cancelled.");
    return answer;
}

/**
 * {@link promptText} for a step whose SKIP is a legitimate answer: declining resolves to `null` instead of
 * aborting the command — cancelling (Ctrl-C / Esc), submitting empty, and a non-interactive stdin all mean
 * "no value", and the caller applies its defined default.
 *
 * The distinction from {@link promptText} is which outcome is a failure. A value the command cannot proceed
 * without (an endpoint URL) SHOULD abort on cancel — there is nothing to continue with. An OPTIONAL step
 * appended to a command whose real work already succeeded must not turn a reflexive Ctrl-C into a non-zero
 * exit that disowns that work; it declines and returns. Reach for this only where the caller genuinely has a
 * defined "user declined" behavior.
 */
export async function promptTextOptional(message: string, opts?: { placeholder?: string }): Promise<string | null> {
    if (!process.stdin.isTTY) return null;
    const answer = await clackText({ message, placeholder: opts?.placeholder });
    if (isCancel(answer)) return null;
    const trimmed = answer.trim();
    return trimmed === "" ? null : trimmed;
}

/**
 * Interactive SECRET prompt for the text commands (API keys, tokens): behaves like
 * {@link promptText} but every typed or pasted character renders masked, so a key never
 * lands in the terminal scrollback. The submitted value is returned in the clear — masking
 * is display-only. TTY-only (see {@link promptText}); cancelling aborts. Text-command layer
 * ONLY — never from the opentui TUI.
 */
export async function promptSecret(message: string, opts?: { validate?: (value: string) => string | undefined }): Promise<string> {
    const shown = visibleText(message);
    if (!process.stdin.isTTY) fail(`${shown}: a value is required, but stdin is not interactive — pass it via configuration instead.`);
    const validate = opts?.validate;
    const answer = await clackPassword({
        message: shown,
        validate: validate ? (v) => validate(v ?? "") : undefined,
    });
    if (isCancel(answer)) fail("Cancelled.");
    return answer;
}

/**
 * Interactive single-choice picker for the text commands, returning the chosen option's
 * string `value`. Callers key options by an id/sentinel and map back to the real object.
 * TTY-only (see {@link promptText}); cancelling aborts the command. Text-command layer ONLY —
 * never from the opentui TUI.
 */
export async function select(message: string, options: { value: string; label: string }[]): Promise<string> {
    if (!process.stdin.isTTY) fail(`${message}: a selection is required, but stdin is not interactive.`);
    const answer = await clackSelect({ message, options });
    if (isCancel(answer)) fail("Cancelled.");
    return answer;
}
