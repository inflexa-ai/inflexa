/**
 * The parts of a pass of the observation log that make no request: the text of the messages that a pass reads, the
 * chunks of one observer request each, the agents of the observer and the reflector, and the join of the new
 * observations into the log. The loop runs the requests (`loop/run-loop.ts`).
 */

import type { ModelMessage, ToolResultPart } from "ai";

import { contextRecordOf, isSyntheticUserMessage } from "../memory/ai-sdk-message-storage.js";
import { countTokens } from "../memory/count-tokens.js";
import { OBSERVER_PROMPT, REFLECTOR_PROMPT } from "../prompts/observation.js";
import { LOG_MAX_TOKENS, OBSERVE_CHUNK_TOKENS } from "./compaction.js";
import type { AgentDefinition } from "./types.js";

/** The agent of the observer or the reflector of `agentId`. It has no tool, and one request is its whole run. */
export function passAgent(agentId: string, kind: "observer" | "reflector", model: string): AgentDefinition {
    return { id: `${agentId}-${kind}`, systemPrompt: kind === "observer" ? OBSERVER_PROMPT : REFLECTOR_PROMPT, model, tools: [], maxIterations: 1 };
}

/**
 * The chunks of the messages that a pass reads. Each message is one line of JSON, thus a text inside a message cannot
 * end the message or start another one, and no `<` of a text can close a tag of the request. A chunk holds whole
 * messages and at most {@link OBSERVE_CHUNK_TOKENS} tokens. A message larger than a chunk has its longest texts cut to
 * their first and last parts. A context record gives no line, because the records after the new marker restate the context.
 */
export function observationChunks(messages: readonly ModelMessage[]): string[] {
    const chunks: string[] = [];
    let open: string[] = [];
    let openTokens = 0;
    for (const message of messages) {
        const entry = entryOf(message);
        if (entry === undefined) continue;
        const { line, tokens, cut } = fitChunk(entry);
        // A cut message is the only message of its chunk.
        if (open.length > 0 && (cut || openTokens + tokens > OBSERVE_CHUNK_TOKENS)) {
            chunks.push(open.join("\n"));
            open = [];
            openTokens = 0;
        }
        open.push(line);
        openTokens += tokens;
        if (cut) {
            chunks.push(open.join("\n"));
            open = [];
            openTokens = 0;
        }
    }
    if (open.length > 0) chunks.push(open.join("\n"));
    return chunks;
}

/** The tokens that a pass reads from `messages`: the lines of {@link observationChunks}, with no context record and no reasoning. */
export function observationTokens(messages: readonly ModelMessage[]): number {
    return messages.reduce((sum, message) => {
        const entry = entryOf(message);
        return entry === undefined ? sum : sum + countTokens(lineOf(entry));
    }, 0);
}

/** The log with the observations of one observer reply after it, under the heading of `date` when the log ends under another date. */
export function appendObservations(log: string | undefined, date: string, observations: string): string {
    const heading = `## ${date}`;
    const lastHeading = (log ?? "")
        .split("\n")
        .filter((line) => line.startsWith("## "))
        .at(-1);
    const parts = log === undefined || log.trim().length === 0 ? [] : [log.trimEnd()];
    if (lastHeading !== heading) parts.push(heading);
    return [...parts, observations.trim()].join("\n\n");
}

/**
 * The log within {@link LOG_MAX_TOKENS}: the oldest low lines go first, then the oldest medium lines, then the oldest
 * lines of each other kind. A date heading stays while another line can go, because it costs few tokens and dates the
 * lines after it.
 */
export function boundLog(log: string): string {
    const lines = log.split("\n");
    const tokens = lines.map((line) => countTokens(line) + 1);
    let total = tokens.reduce((sum, count) => sum + count, 0);
    if (total <= LOG_MAX_TOKENS) return log;
    const dropped = new Set<number>();
    const ranks = [
        (line: string) => line.startsWith("- [low]"),
        (line: string) => line.startsWith("- [medium]"),
        (line: string) => !isDateHeading(line),
        () => true,
    ];
    for (const ranked of ranks) {
        for (const [index, line] of lines.entries()) {
            if (total <= LOG_MAX_TOKENS) break;
            if (dropped.has(index) || !ranked(line)) continue;
            dropped.add(index);
            total -= tokens[index] ?? 0;
        }
    }
    return lines.filter((_line, index) => !dropped.has(index)).join("\n");
}

/** A heading that `appendObservations` writes: `## YYYY-MM-DD`. A line of a model that only starts with `## ` is no such heading. */
function isDateHeading(line: string): boolean {
    const date = line.slice(3);
    return line.startsWith("## ") && date.length === 10 && !Number.isNaN(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
}

/** The date of the observations of a turn that started at `startedAtMs`, as `YYYY-MM-DD` in UTC. */
export function observationDate(startedAtMs: number): string {
    return new Date(startedAtMs).toISOString().slice(0, 10);
}

/** One part of a message: a text, a tool call with its input, a tool result, or a file. */
type EntryPart = { readonly kind: "text" | "tool call" | "tool result" | "file"; readonly tool?: string; readonly text: string };

/** One message as the observer reads it. Only the role `user` holds words of the person. */
type Entry = { readonly role: "user" | "note" | "assistant" | "tool"; readonly parts: readonly EntryPart[] };

/** The escapes of a line beside those of JSON: no text can write a tag, and no character that a model reads as a line break stays raw. */
const LINE_ESCAPES: readonly (readonly [string, string])[] = [
    ["<", "\\u003c"],
    ["\u2028", "\\u2028"],
    ["\u2029", "\\u2029"],
    ["\u0085", "\\u0085"],
];

function lineOf(entry: Entry): string {
    return LINE_ESCAPES.reduce((line, [raw, escaped]) => line.replaceAll(raw, escaped), JSON.stringify(entry));
}

/** The text cut to `keep` characters: its first half, a line that states the cut, and its last half. */
function cutText(text: string, keep: number): string {
    const half = Math.floor(keep / 2);
    return `${text.slice(0, half)}\n[... ${text.length - 2 * half} characters cut ...]\n${text.slice(text.length - half)}`;
}

/** The fewest characters that a cut leaves of a text. */
const MIN_CUT_CHARS = 64;

/** The parts with their middle parts cut to `keep`, and a part that states the cut in their place. */
function cutParts(parts: readonly EntryPart[], keep: number): readonly EntryPart[] {
    if (parts.length <= keep) return parts;
    const head = Math.ceil(keep / 2);
    const cut: EntryPart = { kind: "text", text: `[... ${parts.length - keep} parts cut ...]` };
    return [...parts.slice(0, head), cut, ...parts.slice(parts.length - (keep - head))];
}

/**
 * The line of a message that fits in a chunk. Each text over a limit of characters is cut to the limit, and the limit
 * halves until the line fits. Thus a short text beside a large one stays whole. When no text can get shorter, the
 * middle parts go, half at a time. The cost is a few counts of the line.
 */
function fitChunk(entry: Entry): { readonly line: string; readonly tokens: number; readonly cut: boolean } {
    const line = lineOf(entry);
    const tokens = countTokens(line);
    if (tokens <= OBSERVE_CHUNK_TOKENS) return { line, tokens, cut: false };
    const longest = entry.parts.reduce((most, part) => Math.max(most, part.text.length), 0);
    let limit = Math.max(MIN_CUT_CHARS, Math.floor((longest * OBSERVE_CHUNK_TOKENS * 0.9) / tokens));
    let keep = entry.parts.length;
    for (;;) {
        const parts = cutParts(entry.parts, keep).map((part) => (part.text.length <= limit ? part : { ...part, text: cutText(part.text, limit) }));
        const cutLine = lineOf({ ...entry, parts });
        const cutTokens = countTokens(cutLine);
        if (cutTokens <= OBSERVE_CHUNK_TOKENS || keep === 0) return { line: cutLine, tokens: cutTokens, cut: true };
        if (limit > MIN_CUT_CHARS) limit = Math.max(MIN_CUT_CHARS, Math.floor(limit / 2));
        else keep = Math.floor(keep / 2);
    }
}

function entryOf(message: ModelMessage): Entry | undefined {
    if (contextRecordOf(message) !== undefined) return undefined;
    switch (message.role) {
        case "system":
            return undefined;
        case "user": {
            const role = isSyntheticUserMessage(message) ? "note" : "user";
            if (typeof message.content === "string") return { role, parts: [{ kind: "text", text: message.content }] };
            const parts = message.content.map((part): EntryPart =>
                part.type === "text" ? { kind: "text", text: part.text } : { kind: "file", text: part.mediaType ?? part.type },
            );
            return { role, parts };
        }
        case "assistant": {
            if (typeof message.content === "string") return { role: "assistant", parts: [{ kind: "text", text: message.content }] };
            const parts = message.content.flatMap((part): EntryPart[] => {
                switch (part.type) {
                    case "text":
                        return part.text.length > 0 ? [{ kind: "text", text: part.text }] : [];
                    case "tool-call":
                        return [{ kind: "tool call", tool: part.toolName, text: JSON.stringify(part.input) }];
                    case "tool-result":
                        return [toolResultPart(part)];
                    case "file":
                        return [{ kind: "file", text: part.mediaType }];
                    default:
                        return [];
                }
            });
            return parts.length === 0 ? undefined : { role: "assistant", parts };
        }
        case "tool": {
            const parts = message.content.flatMap((part) => (part.type === "tool-result" ? [toolResultPart(part)] : []));
            return parts.length === 0 ? undefined : { role: "tool", parts };
        }
        default: {
            const unhandled: never = message;
            throw new Error(`unhandled message role: ${JSON.stringify(unhandled)}`);
        }
    }
}

function toolResultPart(part: ToolResultPart): EntryPart {
    const output = part.output;
    const result = (text: string): EntryPart => ({ kind: "tool result", tool: part.toolName, text });
    switch (output.type) {
        case "text":
        case "error-text":
            return result(output.value);
        case "json":
        case "error-json":
            return result(JSON.stringify(output.value));
        case "execution-denied":
            return result(`[not run] ${output.reason ?? ""}`.trimEnd());
        case "content":
            return result(output.value.map((item) => ("text" in item ? item.text : "[attachment]")).join("\n"));
        default: {
            const unhandled: never = output;
            throw new Error(`unhandled tool output: ${JSON.stringify(unhandled)}`);
        }
    }
}
