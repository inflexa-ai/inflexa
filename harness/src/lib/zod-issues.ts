/**
 * Diagnosis and repair of model-authored arguments that failed Zod validation.
 *
 * A Zod issue message is accurate but inert: "Invalid input: expected object,
 * received string" tells a model what the schema wanted, not what it did wrong
 * or how to change the next call. Two failure modes put a whole, well-formed
 * JSON value behind that message:
 *
 *  - **Double encoding** — the model serialized a nested object or array with
 *    `JSON.stringify` and passed the resulting string as the argument value.
 *  - **Wrapper artifacts** — the JSON value arrived intact but with function-call
 *    markup or a markdown fence stuck to it (`{…}</parameter>\n</invoke>`,
 *    ` ```json {…}``` `). The payload is complete; only the wrapper makes it a
 *    string.
 *
 * This module owns both halves of the response for the three model-facing
 * validation sites (`loop/tool-adapter.ts`'s tool-input boundary,
 * `execution/run-synthesis.ts`, `tools/research/generate-plan.ts`):
 *
 *  - `hintForZodIssue` — a **diagnostic only**. It parses nothing into the
 *    caller's data; it distinguishes the two modes so the message the model
 *    reads matches the mistake it actually made. When neither mode explains the
 *    string it stays silent, because speculative advice to a model that is
 *    already misdiagnosing is worse than no advice at all. It also measures a
 *    string that broke a maximum length, because the Zod message gives the
 *    bound and never the length that arrived.
 *  - `repairToolInput` — an **issue-guided** repair: only a path where the
 *    schema wanted an `object`, an `array`, or a `number` and found a string is
 *    even considered, so a tool that legitimately declares a `z.string()` field
 *    is never touched.
 *    It makes validation *reachable*; it never substitutes for it. The caller
 *    re-runs the full schema over the repaired value, and the tool's own
 *    semantic checks still run unchanged.
 *
 * Neither is used by `tools/lib/api-utils.ts`'s `summarizeZodIssues`, whose
 * audience is a developer reading a log about a third-party API response shape —
 * "pass the object directly" is meaningless advice for a payload no one here
 * constructed.
 *
 * Detection walks `issue.path` into the raw input rather than reading the
 * received type off the issue. Zod 4's `invalid_type` issue exposes `expected`
 * but carries no `received` field — the received type appears only inside the
 * human-readable `message`, which is version- and locale-dependent and must
 * not be pattern-matched.
 */

import { z } from "zod";

import { parseJsonAs } from "./parse-json.js";
import { isUnknownArray } from "./unknown-array.js";
import { parseUnknownRecord, UnknownRecordSchema } from "./unknown-containers.js";

/**
 * Strings longer than this are neither parsed nor repaired. A real argument
 * payload is tens of kilobytes; the ceiling exists so a pathological input
 * cannot turn a failed validation into an expensive parse.
 */
const MAX_REPAIRABLE_STRING_LENGTH = 1_000_000;

/** Longest run of offending wrapper text quoted back to the model in a hint. */
const HINT_SNIPPET_LENGTH = 40;

/** A trailing `</parameter>`, optionally followed by `</invoke>`. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the two call-tag closers of the model wire format, stripped from a repaired tool-call text.
const TRAILING_CALL_TAGS = /<\/parameter>\s*(?:<\/invoke>\s*)?$/;

/**
 * A hint for a single Zod issue, or `undefined` when nothing actionable can be
 * said. `input` is the raw value that failed validation — the same value handed
 * to `safeParse` — because the issue alone does not carry the offending value.
 *
 * Fires for a `too_big` issue on a string, which yields the length that arrived
 * and the count to remove.
 *
 * Fires otherwise only for an `invalid_type` issue wanting an `object`, an
 * `array`, or a `number` whose path resolves to a string, and only when that string
 * demonstrably *is* the expected value:
 *
 *  1. it parses in full as JSON of the expected type → double encoding, and
 *  2. it parses only once a wrapper artifact is stripped → the value is intact
 *     but surrounded by content that does not belong.
 *
 * Anything else — a plain string, a truncated fragment, a stray
 * `<parameter name=…>` opener — yields `undefined`.
 *
 * A path that does not resolve — a mismatched shape, a pruned branch — yields
 * `undefined` rather than throwing.
 */
export function hintForZodIssue(issue: z.core.$ZodIssue, input: unknown): string | undefined {
    const overLength = hintForOverLongString(issue, input);
    if (overLength !== undefined) return overLength;

    const expected = repairableExpectation(issue);
    if (expected === undefined) return undefined;

    const value = resolvePath(input, issue.path);
    if (typeof value !== "string" || value.length > MAX_REPAIRABLE_STRING_LENGTH) return undefined;

    if (parseAs(value, expected) !== undefined) {
        return `This argument arrived as a JSON-encoded string. Pass the ${expected} directly as the argument value — not a JSON string containing it.`;
    }

    const { text, removed } = stripWrappers(value);
    if (removed !== "" && parseAs(text, expected) !== undefined) {
        return `This argument arrived with extra content wrapped around the JSON ${expected} (${quoteSnippet(removed)}). Emit only the JSON ${expected} itself as the argument value — no surrounding tags, fences, or prose.`;
    }

    return undefined;
}

/**
 * Repair model-authored tool input whose JSON values arrived as strings behind a
 * wrapper artifact, or double-encoded. Returns a **new** input value with the
 * repairs applied, or `undefined` when nothing was repaired.
 *
 * The repair is guided entirely by `error`: a path is considered only when the
 * schema reported an `invalid_type` there wanting an `object`, an `array`, or a
 * `number` and the value sitting at that path is a string. The parsed result is
 * accepted only if its own type matches what the schema expected, so a string
 * field that happens to hold JSON-looking text is never rewritten. A number is
 * repaired only when the string is one JSON number and nothing else.
 *
 * The input object graph is never mutated: the repaired copy shares every
 * untouched branch and clones only along the paths it patches. Repaired content
 * is not re-examined — one pass, no recursion — and no input causes a throw.
 */
export function repairToolInput(input: unknown, error: z.ZodError): unknown {
    try {
        let repaired: unknown = input;
        let didRepair = false;

        for (const issue of error.issues) {
            const expected = repairableExpectation(issue);
            if (expected === undefined) continue;

            const value = resolvePath(repaired, issue.path);
            if (typeof value !== "string" || value.length > MAX_REPAIRABLE_STRING_LENGTH) continue;

            const parsed = parseAs(value, expected) ?? (expected === "number" ? undefined : parseAs(stripWrappers(value).text, expected));
            if (parsed === undefined) continue;

            repaired = setAtPath(repaired, issue.path, parsed.value);
            didRepair = true;
        }

        return didRepair ? repaired : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Decode a value that a model sent as a JSON-encoded object string, with or
 * without a wrapper artifact. The decoded object is returned when the string
 * parses to one. Each other value comes back as it is, thus a caller can apply
 * this to an argument of any type. This is the repair that `repairToolInput`
 * applies at the loop boundary, for a tool whose schema accepts the string.
 */
export function decodeObjectString(value: unknown): unknown {
    if (typeof value !== "string" || value.length > MAX_REPAIRABLE_STRING_LENGTH) return value;
    const parsed = parseAs(value, "object") ?? parseAs(stripWrappers(value).text, "object");
    return parsed === undefined ? value : parsed.value;
}

/**
 * The measurement of a string that broke its maximum length, or `undefined` for
 * any other issue.
 *
 * A Zod `too_big` message names the bound and stops there. A model reasons in
 * tokens, thus it cannot count the characters that it sent, and it cuts by
 * guess. Each guess costs one rejected call. The hint gives the two numbers
 * that end the guess: the length that arrived, and the count to remove.
 */
function hintForOverLongString(issue: z.core.$ZodIssue, input: unknown): string | undefined {
    if (issue.code !== "too_big" || issue.origin !== "string") return undefined;

    const value = resolvePath(input, issue.path);
    if (typeof value !== "string") return undefined;

    const maximum = Number(issue.maximum);
    if (!Number.isFinite(maximum)) return undefined;

    const excess = value.length - maximum;
    if (excess <= 0) return undefined;

    return `This argument arrived with ${value.length} characters. Remove at least ${excess} characters, and send it again.`;
}

type RepairableType = "object" | "array" | "number";

/** The type that an `invalid_type` issue wants, when a string can hold a value of it. */
function repairableExpectation(issue: z.core.$ZodIssue): RepairableType | undefined {
    if (issue.code !== "invalid_type") return undefined;
    if (issue.expected === "object") return "object";
    if (issue.expected === "array") return "array";
    if (issue.expected === "number") return "number";
    return undefined;
}

/**
 * Parse `raw` as JSON and accept it only when the result's own type matches
 * `expected`. Boxed in a `{ value }` cell so a legitimately parsed `null` or
 * `undefined` stays distinguishable from "did not parse" — a `null` never
 * matches either expectation, but the cell keeps the caller's checks honest.
 */
function parseAs(raw: string, expected: RepairableType): { readonly value: unknown } | undefined {
    try {
        // JSON permits white space around a value, and an exact number has none.
        if (expected === "number") return raw === raw.trim() ? { value: parseJsonAs(raw, z.number()) } : undefined;
        if (expected === "array") return { value: parseJsonAs(raw, z.array(z.json())) };
        return { value: parseJsonAs(raw, UnknownRecordSchema) };
    } catch {
        return undefined;
    }
}

/**
 * Strip the wrapper artifacts a model sticks to an otherwise complete JSON
 * value: trailing function-call markup and a markdown code fence. `removed`
 * collects what came off, for the hint to quote back; it is empty when the
 * string carried no recognized wrapper.
 *
 * Deliberately narrow: only these two shapes. A fragment with a *leading*
 * `<parameter name=…>` opener is not salvageable without inventing content.
 */
function stripWrappers(raw: string): { readonly text: string; readonly removed: string } {
    const removed: string[] = [];
    let text = raw.trim();

    const tags = TRAILING_CALL_TAGS.exec(text);
    if (tags !== null) {
        removed.push(tags[0].trim());
        text = text.slice(0, tags.index).trim();
    }

    if (text.startsWith("```")) {
        const open =
            // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the markdown fence opener with its optional json tag and leading whitespace; the whitespace-to-newline rule is the fence grammar.
            /^```(?:json)?\s*\n/i.exec(text);
        if (open !== null) {
            removed.push(open[0].trim());
            text = text.slice(open[0].length);
        }
        const close =
            // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the closing fence of a repaired block, with whatever whitespace the model left after it.
            /\n```\s*$/.exec(text);
        if (close !== null) {
            removed.push("```");
            text = text.slice(0, close.index);
        }
    }

    return { text: text.trim(), removed: removed.join(" ") };
}

/** Quote wrapper text back to the model, bounded so a hint stays a hint. */
function quoteSnippet(removed: string): string {
    const snippet = removed.length > HINT_SNIPPET_LENGTH ? `${removed.slice(0, HINT_SNIPPET_LENGTH)}…` : removed;
    return `found: ${JSON.stringify(snippet)}`;
}

/**
 * Walk a Zod issue path into the raw input. Returns `undefined` for any key
 * that cannot be traversed, which is indistinguishable from a genuine
 * `undefined` at that path — acceptable here, since the caller only acts on a
 * resolved `string`.
 */
function resolvePath(input: unknown, path: readonly PropertyKey[]): unknown {
    let current: unknown = input;
    for (const key of path) {
        const container = isUnknownArray(current) ? current : parseUnknownRecord(current);
        if (container === undefined) return undefined;
        current = Reflect.get(container, key);
    }
    return current;
}

/**
 * Return a copy of `root` with `value` at `path`, cloning only the containers
 * along that path and sharing every other branch. `root` is left untouched.
 */
function setAtPath(root: unknown, path: readonly PropertyKey[], value: unknown): unknown {
    if (path.length === 0) return value;

    const [key, ...rest] = path;
    if (key === undefined) return value;

    const array = isUnknownArray(root);
    if (array) {
        const child = setAtPath(Reflect.get(root, key), rest, value);
        if (typeof key !== "number") return { ...Object.fromEntries(root.entries()), [key]: child };
        const copy = [...root];
        copy[key] = child;
        return copy;
    }
    const record = parseUnknownRecord(root);
    if (record === undefined) return root;
    const child = setAtPath(Reflect.get(record, key), rest, value);
    return { ...record, [key]: child };
}
