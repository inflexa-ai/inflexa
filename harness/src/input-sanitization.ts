/**
 * Input sanitization — pure, always-on text functions, not a plug-in pipeline.
 * What runs is exactly what is declared here.
 *
 * `normalizeUnicode` and `redactSecrets` are applied once to the incoming user
 * message by the chat route, and never to assistant messages or to the result
 * that a tool gives the model. `stripNulCharacters` is the exception — it
 * applies to tool results.
 *
 * `redactSecretForms`, `redactSecretFields`, and `redactSecretAssignments` are
 * the value-only rules: only the shown values of a tool call (`loop/tool-value.ts`)
 * and the texts of the provenance log (`provenance/entry-text.ts`) get them. They
 * are name-based rules that would mark prose and sequences in a user message. The
 * model reads the unchanged result.
 */

import { toUSVString } from "node:util";
import { isUnknownArray } from "./lib/unknown-array.js";
import { collapseWhitespace, cutText, isWhitespace } from "./lib/text.js";
import { parseUnknownRecord } from "./lib/unknown-containers.js";

/**
 * C0/C1 control characters and DEL, excluding `\t` (U+0009) and `\n`
 * (U+000A) which are legitimate whitespace in user prose.
 */
// oxlint-disable-next-line no-control-regex, eslint-js/no-restricted-syntax -- matching control characters is the intent: this pattern strips invisible C0/C1 bytes and DEL from untrusted user input (see `normalizeUnicode` below).
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/**
 * NFC-normalize and strip control characters.
 *
 * Unicode normalization collapses visually-identical decomposed sequences
 * to a canonical form; control-char stripping removes invisible C0/C1 bytes
 * that could smuggle formatting or terminal escapes.
 */
export function normalizeUnicode(text: string): string {
    return text.normalize("NFC").replace(CONTROL_CHARS, "");
}

/**
 * NUL (U+0000) — the one character a stored message cannot carry. Postgres
 * refuses it inside JSON: a `jsonb` column rejects the insert outright, and a
 * `json` column accepts it but errors the moment a JSON operator reads that row
 * ("U+0000 cannot be converted to text"), which is what `retractLastTurn`'s
 * boundary predicate does. Either way one NUL byte poisons a thread, and it
 * arrives through no fault of the model: tool results carry raw command output
 * and file bytes, which is why they are otherwise left unsanitized.
 */
// oxlint-disable-next-line no-control-regex, eslint-js/no-restricted-syntax -- matching NUL is the intent; see above.
const NUL = /\u0000/g;

/**
 * Strip every NUL from `text`. Applied where a tool result is built — so the
 * loop's in-memory message and the stored row agree byte-for-byte and the
 * prompt-cache prefix survives the round trip — and again where the turn is
 * written, which holds the invariant for writers that are not the loop. User
 * input needs no separate treatment: `normalizeUnicode` already strips NUL along
 * with the rest of the C0 range.
 */
export function stripNulCharacters(text: string): string {
    return text.replace(NUL, "");
}

/**
 * Each entry redacts one structured, prefixed secret format. Every pattern
 * has a prefix (`AKIA`, `sk-`, `gh*_`, `eyJ`, `Bearer`, a DB scheme) that
 * cannot collide with a nucleotide or protein sequence — so none of these
 * false-positive on biological data.
 *
 * The 40-char generic AWS secret pattern and the loose `key:value` "Generic
 * Secret Assignment" pattern are intentionally absent — both are domain-blind
 * and false-positive on nucleotide / protein sequences.
 *
 * `sk-(?!ant-)` excludes `sk-ant-` by lookahead, thus the Anthropic label wins.
 */
const SECRET_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the AWS access-key format with its fixed AKIA prefix and 16-character id body.
    { name: "AWS Access Key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the Anthropic key format with its sk-ant- prefix and base64url body.
    { name: "Anthropic API Key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the generic OpenAI sk- format; the (?!ant-) lookahead leaves the Anthropic keys to their own label.
    { name: "OpenAI API Key", pattern: /\bsk-(?!ant-)[A-Za-z0-9_-]{20,}\b/g },
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the GitHub token format with its gh*_ prefix and 36-character body.
    { name: "GitHub Token", pattern: /\bgh[psoru]_[A-Za-z0-9_]{36,}\b/g },
    {
        name: "JWT Token",
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the three dot-separated base64url JWT segments after the eyJ signature prefix.
        pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    },
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the Bearer scheme with its token characters and padding, the header form of a leaked credential. The token has a digit and 8 characters, or 20 characters, because a bearer of a mutation is normal text.
    { name: "Bearer Token", pattern: /\bBearer\s+(?:(?=[A-Za-z_\-.~+/]*\d)[A-Za-z0-9_\-.~+/]{8,}|[A-Za-z0-9_\-.~+/]{20,})=*/gi },
    {
        name: "Connection String",
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the DB connection schemes with their :// and unquoted authority, the connection-string form of a leaked credential.
        pattern: /\b(?:postgres|postgresql|mysql|mongodb|rediss?|amqps?|mssql)(?:\+[a-z0-9._-]{1,20})?:\/\/[^\s"'`]+/gi,
    },
];

/** A secret in a text, from its first character to the place after its last one. */
type SecretSpan = { readonly name: string; readonly from: number; readonly to: number };

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- only a Unicode property names each mark that composes with the character before it.
const MARK = /\p{M}/u;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the characters that {@link normalizeUnicode} can change: the control characters, and each one from U+0300 on.
const CAN_CHANGE = /[^\t\n\r -~\u00A0-\u02FF]/;

/**
 * The text as {@link normalizeUnicode} gives it, with the place in the source of each character. Letters that compose
 * with no mark, for example of Hangul, stay decomposed, because no secret holds them.
 */
function composedWithPlaces(source: string): { readonly text: string; readonly from: readonly number[]; readonly to: readonly number[] } {
    let text = "";
    const fromAt: number[] = [];
    const toAt: number[] = [];
    let piece = "";
    let end = 0;
    const close = (): void => {
        const composed = normalizeUnicode(piece);
        text += composed;
        for (let i = 0; i < composed.length; i++) {
            fromAt.push(end - piece.length);
            toAt.push(end);
        }
        piece = "";
    };
    for (const char of source) {
        // No character before U+0300 is a mark.
        if (char < "\u0300" || !MARK.test(char)) close();
        piece += char;
        end += char.length;
    }
    close();
    return { text, from: fromAt, to: toAt };
}

type SpansOf = (form: string) => readonly SecretSpan[];

/** A removal can show a secret beside it, thus the search runs again. More rounds than this are no normal text. */
const MAX_REDACTION_ROUNDS = 8;

/**
 * The text with a marker in place of each secret that `spansOf` finds in the text or in its composed form. The result
 * holds none in both forms, and the rest of the text keeps its form.
 */
function withoutSpans(text: string, spansOf: SpansOf): string {
    let out = text;
    for (let round = 0; round < MAX_REDACTION_ROUNDS; round++) {
        const spans = spansInBothForms(out, spansOf);
        if (spans.length === 0) return out;
        out = withMarkers(out, spans);
    }
    return spansInBothForms(out, spansOf).length === 0 ? out : "[REDACTED: Text with secrets]";
}

function spansInBothForms(text: string, spansOf: SpansOf): readonly SecretSpan[] {
    const spans = spansOf(text);
    if (!CAN_CHANGE.test(text)) return spans;
    const composed = composedWithPlaces(text);
    if (composed.text === text) return spans;
    const placed = spansOf(composed.text).map(({ name, from, to }) => ({
        name,
        from: composed.from[from] ?? text.length,
        to: composed.to[to - 1] ?? text.length,
    }));
    return [...spans, ...placed];
}

/** Spans that overlap are one secret. */
function withMarkers(text: string, spans: readonly SecretSpan[]): string {
    let out = "";
    let copied = 0;
    for (const { name, from, to } of [...spans].sort((a, b) => a.from - b.from || b.to - a.to)) {
        if (from >= copied) out += `${text.slice(copied, from)}[REDACTED: ${name}]`;
        copied = Math.max(copied, to);
    }
    return out + text.slice(copied);
}

/**
 * Replace structured secret formats with `[REDACTED: <name>]`, in the text and in its composed form.
 *
 * Only prefixed formats are matched — a 40-nucleotide `ACGT…` string or a
 * 40-residue protein sequence passes through unchanged.
 */
export function redactSecrets(text: string): string {
    return withoutSpans(text, (form) =>
        SECRET_PATTERNS.flatMap(({ name, pattern }) =>
            Array.from(form.matchAll(pattern), ({ index, 0: secret }) => ({ name, from: index, to: index + secret.length })),
        ),
    );
}

/** A key format that {@link redactSplitSecrets} finds by its shape. `name` is the name of the format in {@link SECRET_PATTERNS}. */
type SplitKeyFormat = {
    readonly name: string;
    /** In small letters when `word` is set. */
    readonly prefix: string;
    /** The characters of the body that are no letter and no digit. */
    readonly marks: string;
    /** The least count of characters after the prefix. */
    readonly least: number;
    /** The least count is the length of each key. */
    readonly fixedLength?: true;
    /** The most characters whose shape the search reads, thus each start costs a bounded scan. */
    readonly most: number;
    /** The dots of the body. The first one comes in the first {@link FIRST_PART_CHARS} characters. */
    readonly dots?: number;
    /** The prefix is a word in any case: a gap is after it, and the first piece is no ordinary word. */
    readonly word?: true;
};

/** The first format whose prefix is at a place decides, thus `sk-ant-` comes before `sk-`. */
const SPLIT_KEY_FORMATS: readonly SplitKeyFormat[] = [
    { name: "Anthropic API Key", prefix: "sk-ant-", marks: "-_", least: 20, most: 200 },
    { name: "OpenAI API Key", prefix: "sk-", marks: "-_", least: 20, most: 200 },
    ...["ghp_", "gho_", "ghs_", "ghr_", "ghu_"].map((prefix) => ({
        name: "GitHub Token",
        prefix,
        marks: "_",
        least: 36,
        fixedLength: true as const,
        most: 200,
    })),
    { name: "JWT Token", prefix: "eyJ", marks: "-_.", least: 32, most: 4_096, dots: 2 },
    // A shorter least length would take a list of gene names after the word "bearer".
    { name: "Bearer Token", prefix: "bearer", marks: "-_.~+/=", least: 16, most: 200, word: true },
];

const AWS_KEY = { name: "AWS Access Key", prefix: "AKIA", length: 16 } as const;

/** The least share of neighbors that change between a small letter, a capital, and a digit. A random key has about 0.6, and a list of gene names has less than 0.4. */
const KEY_CHANGE_SHARE = 0.4;

/** A next piece of a key that is not in groups has this length and this share. A technical name is shorter or has less. */
const NEXT_PIECE = { least: 16, share: 0.5 } as const;

/** The groups of a key that can look like a word before two groups that do not. More of them are a sentence. */
const MAX_WORD_GROUPS = 3;

/** A piece of a `Bearer` token has a digit and this length: a token in hexadecimal has few changes. */
const TOKEN_PIECE_CHARS = 8;

/** The most characters of the first part of a JWT. A text with no dot there, or with another shape, costs no longer scan. */
const FIRST_PART_CHARS = 300;

/** A blank symbol: a person sees a space, but Unicode calls it a symbol. */
const BLANK_SYMBOLS: readonly string[] = ["\u2800", "\u{1D159}"];

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- only a Unicode property names each character that a person does not see.
const HIDDEN_CHAR = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

/** A character that a person sees, with its place in the text and what is between it and the seen character before it. */
type SeenChar = { readonly char: string; readonly from: number; readonly to: number; readonly before: "nothing" | "hidden" | "space" };

function seenCharsOf(text: string): SeenChar[] {
    const seen: SeenChar[] = [];
    let before: SeenChar["before"] = "nothing";
    let from = 0;
    for (const char of text) {
        const to = from + char.length;
        if (isWhitespace(char) || BLANK_SYMBOLS.includes(char)) before = "space";
        else if (HIDDEN_CHAR.test(char)) before = before === "space" ? "space" : "hidden";
        else {
            seen.push({ char, from, to, before });
            before = "nothing";
        }
        from = to;
    }
    return seen;
}

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- characters that many fonts show as nothing or as a box: private use, noncharacters, the object placeholder, the blank hieroglyphs, and the Khitan filler.
const PLACEHOLDER_CHAR = /[\p{Co}\p{Noncharacter_Code_Point}\u{FFFC}\u{13441}\u{13442}\u{16FE4}]/u;

function isLoneSurrogate(char: string): boolean {
    return char.length === 1 && char >= "\ud800" && char <= "\udfff";
}

/** Whether a text holds a character that a person does not see. A space, a tab, and a line break are normal text. */
export function hasHiddenCharacter(text: string): boolean {
    for (const char of text) {
        if (char === "\t" || char === "\n" || char === "\r") continue;
        if (HIDDEN_CHAR.test(char) || PLACEHOLDER_CHAR.test(char) || BLANK_SYMBOLS.includes(char) || isLoneSurrogate(char)) return true;
    }
    return false;
}

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- only a Unicode property names each character that ends a line or that a person does not see.
const UNSEEN_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** The text of another system as one line of at most `maxChars`, with a space for each line break and each hidden character. */
export function singleLineOf(text: string, maxChars: number): string {
    const line = text.replace(UNSEEN_CHARS, " ").trim();
    return toUSVString(cutText(line, maxChars));
}

/** The text without its secrets, also one that a space or a line break splits. Do this before a cut: no rule finds the rest of a divided secret. */
export function withoutSecrets(text: string): string {
    return redactSecrets(redactSplitSecrets(text));
}

/** The rules look at each character, and a body of another system has no limit of its own. */
const MAX_SCANNED_CHARS = 65_536;

/**
 * The cut of a text that can hold any secret, for example prose of an agent or the body of another system. Each rule runs on the
 * whole text, thus no part of a divided secret stays.
 */
export function cutWithoutSecrets(text: string, max: number): string {
    if (text.length > MAX_SCANNED_CHARS) return `(a text of ${String(text.length)} characters, too long to show)`;
    return cutText(collapseWhitespace(redactSecretForms(withoutSecrets(text))), max);
}

/** Whether a text holds a credential, also one that a space, a line break, or a hidden character splits. */
export function holdsSecret(text: string): boolean {
    // The shape rules of a split key let a short or a uniform one pass. A key wrapped over lines is whole without its breaks.
    const joined = text.replace(UNSEEN_CHARS, "");
    return withoutSecrets(text) !== text || redactSecrets(joined) !== joined;
}

type CharKind = "small" | "capital" | "digit" | "other";

function kindOf(char: string): CharKind {
    if (char >= "a" && char <= "z") return "small";
    if (char >= "A" && char <= "Z") return "capital";
    return char >= "0" && char <= "9" ? "digit" : "other";
}

function startsWord(seen: readonly SeenChar[], start: number): boolean {
    const previous = seen[start - 1];
    if (previous === undefined || seen[start]?.before !== "nothing") return true;
    return kindOf(previous.char) === "other" && previous.char !== "_";
}

function startsAt(seen: readonly SeenChar[], start: number, prefix: string, anyCase = false): boolean {
    for (let i = 0; i < prefix.length; i++) {
        const char = seen[start + i]?.char;
        if (char !== prefix[i] && (!anyCase || char?.toLowerCase() !== prefix[i])) return false;
    }
    return startsWord(seen, start);
}

/** What one piece of a key, the characters between two gaps, says about its shape. */
type Piece = {
    /** The index after the last character that the scan read. */
    readonly end: number;
    readonly pairs: number;
    readonly changes: number;
    readonly dots: number;
    readonly hasDigit: boolean;
    /** Letters with a digit, or a capital after a small letter. An ordinary word or number has neither. */
    readonly mixed: boolean;
};

function isBodyChar(char: string, { marks }: SplitKeyFormat): boolean {
    return kindOf(char) !== "other" || marks.includes(char);
}

/** The piece from `start` to the next gap, to the first character that no body of the format holds, or to the most characters of the format. */
function pieceAt(seen: readonly SeenChar[], start: number, format: SplitKeyFormat): Piece {
    let end = start;
    let pairs = 0;
    let changes = 0;
    let dots = 0;
    let hasDigit = false;
    let mixed = false;
    let previous: CharKind = "other";
    for (let next = seen[end]; next !== undefined && end - start < format.most; next = seen[end]) {
        if ((end > start && next.before === "space") || !isBodyChar(next.char, format)) break;
        const kind = kindOf(next.char);
        if (next.char === ".") dots++;
        if (kind === "digit") hasDigit = true;
        if (kind !== "other" && previous !== "other") {
            pairs++;
            if (kind !== previous) changes++;
            if (kind !== previous && !(previous === "capital" && kind === "small")) mixed = true;
        }
        previous = kind;
        end++;
    }
    return { end, pairs, changes, dots, hasDigit, mixed };
}

/** The end of the piece that goes on at `at`. Only a found key reads it, and the search continues behind it, thus the cost stays linear. */
function endOfPiece(seen: readonly SeenChar[], at: number, format: SplitKeyFormat): number {
    let end = at;
    for (let next = seen[end]; next !== undefined && next.before !== "space" && isBodyChar(next.char, format); next = seen[end]) end++;
    return end;
}

function hasDotInFirstPart(seen: readonly SeenChar[], start: number, format: SplitKeyFormat): boolean {
    for (let at = start; at < start + FIRST_PART_CHARS; at++) {
        const next = seen[at];
        if (next === undefined || !isBodyChar(next.char, format)) return false;
        if (next.char === ".") return true;
    }
    return false;
}

/** The pieces of a body up to its least length, when their shape is the shape of a key. */
type KeyStart = {
    readonly end: number;
    /** The size of the groups, when the pieces after the first one have one size. */
    readonly groupSize?: number;
    /** Each piece is a piece of a token: see {@link TOKEN_PIECE_CHARS}. */
    readonly tokenPieces: boolean;
};

function keyStartAt(seen: readonly SeenChar[], bodyStart: number, format: SplitKeyFormat): KeyStart | undefined {
    if (format.word === true && seen[bodyStart]?.before === "nothing") return undefined;
    if (format.dots !== undefined && !hasDotInFirstPart(seen, bodyStart, format)) return undefined;
    let pairs = 0;
    let changes = 0;
    let dots = 0;
    let tokenPieces = format.word === true;
    const lengths: number[] = [];
    for (let at = bodyStart; at - bodyStart <= format.most;) {
        const piece = pieceAt(seen, at, format);
        const length = piece.end - at;
        if (length === 0) return undefined;
        tokenPieces &&= piece.hasDigit && length >= TOKEN_PIECE_CHARS;
        if (format.word === true && lengths.length === 0 && !piece.mixed && !tokenPieces) return undefined;
        lengths.push(length);
        pairs += piece.pairs;
        changes += piece.changes;
        dots += piece.dots;
        at = piece.end;
        const read = at - bodyStart;
        const hasKeyShape = tokenPieces || changes >= pairs * KEY_CHANGE_SHARE;
        // An ordinary word does not complete a key that is too short, unless each key of the format has that length.
        const canEnd = piece.mixed || tokenPieces || (format.fixedLength === true && read === format.least);
        if (read >= format.least && hasKeyShape && canEnd && dots >= (format.dots ?? 0)) {
            // The prefix is a part of the first group, thus the rest of that group is shorter.
            const groups = lengths.length > 1 ? lengths.slice(1) : lengths;
            const inGroups = (lengths.length > 1 || tokenPieces) && groups.every((size) => size === groups[0]);
            return { end: endOfPiece(seen, at, format), groupSize: inGroups ? groups[0] : undefined, tokenPieces };
        }
        if (seen[at]?.before !== "space" || (read > FIRST_PART_CHARS && !hasKeyShape)) return undefined;
    }
    return undefined;
}

/**
 * The index after the last character of the key of `format`, whose prefix is at `start`, or `undefined` when the text
 * there is no key.
 *
 * After the least length, normal text can come, thus a next piece must show that it belongs to the key. It is long and
 * changes often, or it has the size of the groups before it. A group that looks like a word goes only with two groups
 * behind it that do not, thus a sentence after a key stays.
 */
function endOfKey(seen: readonly SeenChar[], start: number, format: SplitKeyFormat): number | undefined {
    const key = keyStartAt(seen, start + format.prefix.length, format);
    if (key === undefined) return undefined;
    let end = key.end;
    let wordGroups = 0;
    let keyGroups = 0;
    for (let at = end; seen[at]?.before === "space";) {
        const piece = pieceAt(seen, at, format);
        const length = piece.end - at;
        at = piece.end;
        if (length >= NEXT_PIECE.least && piece.changes >= piece.pairs * NEXT_PIECE.share) {
            at = endOfPiece(seen, at, format);
            end = at;
            continue;
        }
        if (length === 0 || length !== key.groupSize) break;
        if (piece.mixed || (key.tokenPieces && piece.hasDigit)) {
            keyGroups++;
            if (wordGroups > 0 && keyGroups < 2) continue;
            wordGroups = 0;
            end = at;
        } else {
            wordGroups++;
            keyGroups = 0;
            if (wordGroups > MAX_WORD_GROUPS) break;
        }
    }
    // A period at the end of a sentence is no part of a key.
    while (seen[end - 1]?.char === ".") end--;
    return end;
}

/**
 * The end of an AWS key at `start`. Its one alphabet of capitals and digits also spells a protein, thus the count of its
 * characters is exact, and one of them is a digit.
 */
function endOfAwsKey(seen: readonly SeenChar[], start: number): number | undefined {
    if (!startsAt(seen, start, AWS_KEY.prefix)) return undefined;
    const end = start + AWS_KEY.prefix.length + AWS_KEY.length;
    const kinds = seen.slice(start + AWS_KEY.prefix.length, end).map(({ char }) => kindOf(char));
    if (kinds.length < AWS_KEY.length || !kinds.includes("digit") || kinds.some((kind) => kind === "small" || kind === "other")) return undefined;
    const after = seen[end];
    return after === undefined || after.before === "space" || kindOf(after.char) === "other" ? end : undefined;
}

function splitKeyAt(seen: readonly SeenChar[], start: number): { readonly name: string; readonly end: number } | undefined {
    const awsEnd = endOfAwsKey(seen, start);
    if (awsEnd !== undefined) return { name: AWS_KEY.name, end: awsEnd };
    const format = SPLIT_KEY_FORMATS.find(({ prefix, word }) => startsAt(seen, start, prefix, word));
    const end = format === undefined ? undefined : endOfKey(seen, start, format);
    return format === undefined || end === undefined ? undefined : { name: format.name, end };
}

const SPLIT_CONNECTION =
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- a connection string whose password has gaps, over a text with one space for each gap: the scheme, a user with at most one gap, a colon, and a password that is in quotes or has at most three gaps. Each part excludes the character that ends it, thus the match has one reading, and each start costs a bounded scan.
    /(?<scheme>(?:postgres|postgresql|mysql|mongodb|rediss?|amqps?|mssql)(?:\+[a-z0-9._-]{1,20})? ?:\/\/) ?(?<user>[^ @:/"'`]*(?: [^ @:/"'`]*)?):(?<password> ?(?:"(?:[^"\\]|\\.){1,200}"|'(?:[^'\\]|\\.){1,200}'|[^ @"'`]{0,200}(?: [^ @"'`]{0,200}){0,3}))@[^ "'`]+/gi;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- digits that end where a port ends, then the words after them: a path or a punctuation mark can come before the first gap.
const PORT_AND_WORDS = /^\d{1,5}(?<after>[/?#][^ ]*|[,;.)\]]+)?(?<words> .*)$/;

/**
 * Whether the text between the colon and the `@` is the port of a host and the words after it, and the `@` belongs to
 * the address of a person. `cache:6379 bob@lab.org` alone reads as a user and a password.
 */
function isPort(user: string, password: string): boolean {
    const port = PORT_AND_WORDS.exec(password)?.groups;
    if (port === undefined) return false;
    return user === "localhost" || user.includes(".") || port["after"] !== undefined || port["words"]?.trim().includes(" ") === true;
}

/** The connection strings in the seen characters: the index after the last character of each one, by the index of its first. */
function splitConnectionsOf(seen: readonly SeenChar[]): ReadonlyMap<number, number> {
    let visible = "";
    const indexAt: number[] = [];
    for (const [index, { char, before }] of seen.entries()) {
        if (before === "space") {
            visible += " ";
            indexAt.push(index);
        }
        visible += char;
        for (let unit = 0; unit < char.length; unit++) indexAt.push(index);
    }
    const endByStart = new Map<number, number>();
    // The pattern carries `lastIndex`, and this function runs to its end with no await, thus no other call reads it.
    SPLIT_CONNECTION.lastIndex = 0;
    for (let match = SPLIT_CONNECTION.exec(visible); match !== null; match = SPLIT_CONNECTION.exec(visible)) {
        const { scheme = "", user = "", password = "" } = match.groups ?? {};
        const start = indexAt[match.index];
        const last = indexAt[match.index + match[0].length - 1];
        if (start === undefined || last === undefined) break;
        if (startsWord(seen, start) && !isPort(user, password)) endByStart.set(start, last + 1);
        // The words after a port can hold the next connection string.
        else SPLIT_CONNECTION.lastIndex = match.index + scheme.length;
    }
    return endByStart;
}

/**
 * Replace each secret that white space, an invisible character, or a blank symbol splits, with the marker of
 * {@link redactSecrets}. Run it before `redactSecrets`, which sees only the first piece of such a secret.
 *
 * To delete the gaps first would join normal words into a key. Thus a key counts by its shape: see
 * {@link KEY_CHANGE_SHARE}.
 */
export function redactSplitSecrets(text: string): string {
    return withoutSpans(text, splitSecretsOf);
}

function splitSecretsOf(text: string): SecretSpan[] {
    const seen = seenCharsOf(text);
    const connections = splitConnectionsOf(seen);
    const spans: SecretSpan[] = [];
    for (let i = 0; i < seen.length; i++) {
        const connectionEnd = connections.get(i);
        const secret = connectionEnd === undefined ? splitKeyAt(seen, i) : { name: "Connection String", end: connectionEnd };
        const first = seen[i];
        const last = secret === undefined ? undefined : seen[secret.end - 1];
        if (secret === undefined || first === undefined || last === undefined) continue;
        spans.push({ name: secret.name, from: first.from, to: last.to });
        i = secret.end - 1;
    }
    return spans;
}

/**
 * The words that end the name of a field that holds a secret. A name is compared with the case, `_`, and `-` removed.
 * The name must END with the word, not hold it: `max_tokens`, `tokenizer`, and `tokenCount` hold no secret. `pass` also
 * ends a name such as `bypass`, which costs a shown fact only. `pwd` is not a word: `PWD` is the working directory.
 */
const SECRET_NAME_WORDS: readonly string[] = [
    "password",
    "passwd",
    "pass",
    "secret",
    "secretkey",
    "token",
    "apikey",
    "accesskey",
    "privatekey",
    "credential",
    "credentials",
    "authorization",
    "cookie",
];

export function isSecretName(name: string): boolean {
    const folded = name.toLowerCase().replaceAll("_", "").replaceAll("-", "");
    return SECRET_NAME_WORDS.some((word) => folded.endsWith(word));
}

const SECRET_FIELD_MARKER = "[REDACTED: Secret Field]";
const SECRET_ASSIGNMENT_MARKER = "[REDACTED: Secret Assignment]";
const REDACTED_PASSWORD = "[REDACTED: Password]";
const SECRET_FLAG_MARKER = "[REDACTED: Secret Flag]";

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- an argv element that is a long option, `--name`, with no value in it. The name is bounded, thus the test of an element is bounded.
const ARGV_FLAG = /^--([A-Za-z0-9][A-Za-z0-9_.-]{0,80})$/;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the credential of an argv element after `-u` or `--user`: the user, a colon, and the password to the end of the element. The user holds no colon, so the match has one reading.
const ARGV_CREDENTIAL = /^([^:]*):[\s\S]*$/;

/**
 * A copy of an array of strings in which the element after a `--name` element with a secret name is the redaction
 * marker, and the element after `-u` or `--user` loses its password. A command line that is an array of words has no
 * text in which the flag rules can see the flag and its value together.
 */
function redactArgvValues(array: readonly unknown[]): unknown[] {
    return array.map((element, index) => {
        const before = array[index - 1];
        if (typeof element !== "string" || typeof before !== "string") return redactSecretFields(element);
        if (before === "-u" || before === "--user") return element.replace(ARGV_CREDENTIAL, `$1:${REDACTED_PASSWORD}`);
        const flag = ARGV_FLAG.exec(before);
        if (flag?.[1] !== undefined && isSecretName(flag[1]) && !element.startsWith("--")) return SECRET_FLAG_MARKER;
        return element;
    });
}

/**
 * A copy of a JSON value in which the value of each object field with a secret name is the redaction marker. The
 * walk goes to each depth, thus the `GITHUB_TOKEN` field of an `env` object is found. An array applies the rule of
 * {@link redactArgvValues} to its strings. The rule belongs to the values of a tool call only. `redactSecrets` stays
 * free of any name-based rule, because a user message holds prose and sequences that such a rule would mark.
 */
export function redactSecretFields(value: unknown): unknown {
    if (isUnknownArray(value)) return redactArgvValues(value);
    const record = parseUnknownRecord(value);
    if (record === undefined) return value;
    const out: Record<string, unknown> = {};
    for (const [name, field] of Object.entries(record)) {
        out[name] = isSecretName(name) && field !== null && field !== undefined ? SECRET_FIELD_MARKER : redactSecretFields(field);
    }
    return out;
}

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the shell and environment form NAME=value, with a quoted value that ends at its closing quote (an escaped quote inside a double-quoted value does not end it) or a value up to the next separator. A quote that does not close holds the rest of the text, because a cut text can end inside a secret. A name has at most 80 characters, thus a long run of name characters costs a bounded scan at each start. A value does not start with `=`, thus a comparison `token == x` stays whole, and a value that an earlier rule already replaced stays as it is.
const ASSIGNMENT = /([A-Za-z0-9_.-]{1,80})=(?!=|\[REDACTED: [A-Za-z ]{1,30}\])("(?:[^"\\]|\\.)*(?:"|\\?$)|'[^']*(?:'|$)|[^\s"'\\&;,]+)/g;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a quoted field `"name": value`. The value is a string that ends at its closing quote (an escaped quote inside it does not end it, and a quote that does not close holds the rest of the text), or a number or a bare word that ends at a separator. A bare value does not start a nested object or array.
const QUOTED_FIELD = /"([^"\\\s]{1,80})"(\s*:\s*)(?:"((?:[^"\\]|\\.)*)(?:"|\\?$)|([^\s",}\]{[][^\s",}\]]*))/g;

/**
 * Replace the value of each `NAME=value` assignment and of each quoted `"name": value` field whose name ends with a
 * secret word. A caller runs it on a plain text or on one string of a JSON value, never on serialized JSON, because a
 * JSON escape hides the quotes that the rules read. It runs on the text of a tool call value only. See
 * {@link redactSecretFields}.
 */
export function redactSecretAssignments(text: string): string {
    return text
        .replace(ASSIGNMENT, (whole, name: string) => (isSecretName(name) ? `${name}=${SECRET_ASSIGNMENT_MARKER}` : whole))
        .replace(QUOTED_FIELD, (whole, name: string, colon: string, quoted: string | undefined) => {
            if (!isSecretName(name)) return whole;
            return quoted === undefined ? `"${name}"${colon}${SECRET_FIELD_MARKER}` : `"${name}"${colon}"${SECRET_FIELD_MARKER}"`;
        });
}

const PRIVATE_KEY_MARKER = "[REDACTED: Private Key]";
const URL_PASSWORD_MARKER = "[REDACTED: URL Password]";
const SECRET_PAIR_MARKER = "[REDACTED: Secret Pair]";
const COOKIE_MARKER = "[REDACTED: Cookie]";

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the begin line and the end line of a PEM private-key block. The label is bounded and holds no newline, thus each line is read once.
const PRIVATE_KEY_LINE = /-----(BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;

/**
 * Replace each private-key block, from its begin line to its end line. A begin line with no end line hides the rest of
 * the text. An end line with no begin line before it hides the text from the start of the text, or from the end of the
 * block before it, because a window or a cut can start inside a block.
 */
export function redactPrivateKeyBlocks(text: string): string {
    let out = "";
    let copied = 0;
    let blockStart = -1;
    for (const line of text.matchAll(PRIVATE_KEY_LINE)) {
        if (line[1] === "BEGIN") {
            if (blockStart < 0) blockStart = line.index;
            continue;
        }
        out += text.slice(copied, blockStart >= 0 ? blockStart : copied) + PRIVATE_KEY_MARKER;
        copied = line.index + line[0].length;
        blockStart = -1;
    }
    if (blockStart >= 0) return out + text.slice(copied, blockStart) + PRIVATE_KEY_MARKER;
    return out + text.slice(copied);
}

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a URL with a user and a password, `scheme://user:password@host`. The user holds no colon, so the match has one reading, and the password ends at the first `@`, `/`, or space.
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{0,30}:\/\/[^\s:@/?#"'`]{0,200}):[^\s@/"'`]{1,500}@/gi;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the `-u user:password` and `--user user:password` options of curl and similar tools, with an unquoted, a double-quoted, or a single-quoted credential. The user holds no colon, so the match has one reading.
const USER_OPTION = /(^|\s)(-u|--user)(\s+|=)(?:"([^":\s]*):[^"]*"?|'([^':\s]*):[^']*'?|([^\s:"']*):\S*)/g;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a `Cookie` or `Set-Cookie` header, whose value runs to the end of its line.
const COOKIE_HEADER = /(^|\s)((?:Set-)?Cookie)([ \t]*:[ \t]*)[^\r\n]+/gi;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a command flag `--name value` or `--name=value`. The value is a quoted string (a quote that does not close holds the rest of the text) or the next word. A word that starts a flag is no value.
const COMMAND_FLAG = /(^|\s)--([A-Za-z0-9][A-Za-z0-9_.-]{0,80})(=|\s+)(?!--)("(?:[^"\\]|\\.)*(?:"|\\?$)|'[^']*(?:'|$)|\S+)/g;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the start of a `name: value` pair of a header or of YAML: the name after a line start, a space, a comma, an opening bracket, or an opening quote, then its colon. The name has at most 80 characters, thus the scan at each start is bounded.
const PAIR_START = /(^|[\s,{("'])([A-Za-z][A-Za-z0-9_.-]{0,80})[ \t]*:[ \t]*/gm;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the value of a `name: value` pair, read at the end of its start: a quoted string, or the text up to the end of the line or the next quote.
const PAIR_VALUE = /"(?:[^"\\\r\n]|\\.)*"?|'[^'\r\n]*'?|[^\r\n"']+/y;

/**
 * Replace the value of each `name: value` pair whose name ends with a secret word. The scan goes on after the colon of
 * a name that holds no secret, thus a secret pair later on the same line is found. Each step moves forward, thus the
 * cost is linear.
 */
function redactNameValuePairs(text: string): string {
    // The patterns carry `lastIndex`, and this function runs to its end with no await, thus no call reads it between two steps of another.
    const start = PAIR_START;
    const value = PAIR_VALUE;
    start.lastIndex = 0;
    let out = "";
    let copied = 0;
    for (let pair = start.exec(text); pair !== null; pair = start.exec(text)) {
        const name = pair[2] ?? "";
        const end = pair.index + pair[0].length;
        if (!isSecretName(name)) {
            // The blanks after the colon stay available as the lead of the next name.
            start.lastIndex = end - (pair[0].length - pair[0].trimEnd().length);
            continue;
        }
        value.lastIndex = end;
        const shown = value.exec(text);
        if (shown === null) continue;
        out += `${text.slice(copied, end)}${SECRET_PAIR_MARKER}`;
        copied = end + shown[0].length;
        start.lastIndex = copied;
    }
    return out + text.slice(copied);
}

/**
 * Replace the secret that each of these forms holds: a private-key block, the password of a URL, the password of a
 * `-u user:password` option, the value of a `Cookie` header, the value of a `--name value` flag, the value of a
 * `name: value` pair, and each form of {@link redactSecretAssignments}. A name must end with a secret word.
 * It covers these forms only: a text can hold a secret in a different form. It runs on the text of a tool call value
 * only, on a plain text or on one string of a JSON value.
 */
export function redactSecretForms(text: string): string {
    const withoutKeys = redactPrivateKeyBlocks(text);
    const withRedactedUrls = withoutKeys.replace(URL_PASSWORD, `$1:${URL_PASSWORD_MARKER}@`);
    const withoutUserOptions = withRedactedUrls.replace(
        USER_OPTION,
        (_whole, lead: string, option: string, joint: string, double: string | undefined, single: string | undefined, bare: string | undefined) => {
            const quote = double !== undefined ? '"' : single !== undefined ? "'" : "";
            const user = double ?? single ?? bare ?? "";
            return `${lead}${option}${joint}${quote}${user}:${REDACTED_PASSWORD}${quote}`;
        },
    );
    const withoutCookies = withoutUserOptions.replace(COOKIE_HEADER, `$1$2$3${COOKIE_MARKER}`);
    const withoutFlags = withoutCookies.replace(COMMAND_FLAG, (whole, lead: string, name: string, joint: string) =>
        isSecretName(name) ? `${lead}--${name}${joint}${SECRET_FLAG_MARKER}` : whole,
    );
    return redactSecretAssignments(redactNameValuePairs(withoutFlags));
}
