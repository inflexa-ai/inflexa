/**
 * Cuts the trailing run of the characters in `chars` off `text`. It replaces `text.replace(/[chars]+$/, "")`.
 * Each member of `chars` is one UTF-16 unit, for example `"/"` or `"/\\"`.
 */
export function trimTrailing(text: string, chars: string): string {
    let end = text.length;
    while (end > 0 && chars.includes(text.charAt(end - 1))) end--;
    return text.slice(0, end);
}

/** True for a non-empty text whose each character is `0` to `9`. It replaces `/^\d+$/.test(text)`, and it refuses a sign, an exponent, white space, and a non-ASCII digit. */
export function isAsciiDigits(text: string): boolean {
    if (text === "") return false;
    for (const char of text) {
        if (char < "0" || char > "9") return false;
    }
    return true;
}

/** True when `char` is one white space character: one that `String.prototype.trim` removes, which is the set of `\s`. */
export function isWhitespace(char: string): boolean {
    return char !== "" && char.trim() === "";
}

/** True when `text` holds a white space character. It replaces `/\s/.test(text)`. */
export function hasWhitespace(text: string): boolean {
    for (const char of text) {
        if (isWhitespace(char)) return true;
    }
    return false;
}

/**
 * Splits `text` on each run of white space. It replaces `text.split(/\s+/)` and gives the same array:
 * a leading or a trailing run gives an empty first or last item, and the empty text gives `[""]`.
 */
export function splitWhitespace(text: string): string[] {
    const items: string[] = [];
    let current = "";
    let inRun = false;
    for (const char of text) {
        if (isWhitespace(char)) {
            if (!inRun) {
                items.push(current);
                current = "";
                inRun = true;
            }
        } else {
            current += char;
            inRun = false;
        }
    }
    items.push(current);
    return items;
}

/** Replaces each run of white space in `text` with one space. It replaces `text.replace(/\s+/g, " ")`. */
export function collapseWhitespace(text: string): string {
    return splitWhitespace(text).join(" ");
}

/** `text` without `prefix` at its start. It replaces `text.replace(/^prefix/, "")` for a literal prefix, and it cuts one copy only. */
export function withoutPrefix(text: string, prefix: string): string {
    return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

/** `text` without `suffix` at its end. It replaces `text.replace(/suffix$/, "")` for a literal suffix, and it cuts one copy only. */
export function withoutSuffix(text: string, suffix: string): string {
    return text.endsWith(suffix) ? text.slice(0, text.length - suffix.length) : text;
}

/**
 * True when the lowercase of `text` holds one of `phrases`. Each phrase is lowercase. It replaces a case-insensitive
 * alternation such as `/no such image|image not known/i.test(text)`. The two forms agree on ASCII text, and they differ
 * on a rare non-ASCII case form such as the Kelvin sign.
 */
export function mentionsAny(text: string, phrases: readonly string[]): boolean {
    const lower = text.toLowerCase();
    return phrases.some((phrase) => lower.includes(phrase));
}

export const ASCII_LOWERCASE = "abcdefghijklmnopqrstuvwxyz";
export const ASCII_UPPERCASE = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
export const ASCII_DIGITS = "0123456789";

/**
 * True for a non-empty `text` whose each character is in `rest` and whose first character is in `first`. It replaces
 * `/^[first][rest]*$/`. The two alphabets are strings of single characters, for example {@link ASCII_LOWERCASE}.
 */
export function consistsOf(text: string, rest: string, first: string = rest): boolean {
    if (text === "") return false;
    let isFirst = true;
    for (const char of text) {
        if (!(isFirst ? first : rest).includes(char)) return false;
        isFirst = false;
    }
    return true;
}

/**
 * True when an HTTP header can carry `token` as it is: each character is visible ASCII. A token never needs a
 * different character, and `fetch` refuses a header value with a line break or a character past U+00FF in an error
 * that quotes the whole value. Thus a token is checked before the first request, and the error holds no text of it.
 */
export function isHeaderToken(token: string): boolean {
    if (token === "") return false;
    for (let i = 0; i < token.length; i++) {
        const code = token.charCodeAt(i);
        if (code < 0x21 || code > 0x7e) return false;
    }
    return true;
}

/** True when `char` is one printable ASCII character, from the space to `~`. It replaces `/[\x20-\x7e]/.test(char)` for one character. */
export function isPrintableAscii(char: string): boolean {
    return char.length === 1 && char >= " " && char <= "~";
}

/** True for an `https:` URL, by the parser that a browser uses. A prefix check would miss case and leading space. */
export function isHttpsUrl(value: string): boolean {
    return URL.canParse(value) && new URL(value).protocol === "https:";
}

const SHELL_PLAIN_CHARS = ASCII_LOWERCASE + ASCII_UPPERCASE + ASCII_DIGITS + "@%+=:,./-_";

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- The Unicode categories and the property of the characters with no glyph have no string API: a property escape is the only test of them.
const UNSEEN_CHARS = /(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800\u{1D159}]/gu;

/**
 * `text` with each character that a person cannot see written as its code, for example `\u202E`: a control or a direction
 * character, a character with no width, and each space that is not U+0020. Nothing is deleted, thus the text that a
 * person accepts never hides a difference from what runs.
 */
export function withVisibleCodes(text: string): string {
    return text.replace(UNSEEN_CHARS, (char) => {
        const code = (char.codePointAt(0) ?? 0).toString(16).toUpperCase();
        return code.length > 4 ? `\\U${code.padStart(8, "0")}` : `\\u${code.padStart(4, "0")}`;
    });
}

function shellWord(word: string): string {
    if (consistsOf(word, SHELL_PLAIN_CHARS)) return word;
    // `$'...'` of bash and zsh reads `\u202E` as the character, thus the line still names the same word.
    if (word.search(UNSEEN_CHARS) !== -1) return `$'${withVisibleCodes(word.replaceAll("\\", "\\\\").replaceAll("'", "\\'"))}'`;
    return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** Whether a process gets `word` whole: a NUL ends an argument, and an unpaired surrogate has no form in UTF-8. */
export function isArgumentText(word: string): boolean {
    return !word.includes("\0") && word.isWellFormed();
}

/**
 * `words` as one command line that a shell reads as the same words, with no character that a person cannot see. No line
 * can name a word that {@link isArgumentText} refuses: its code still shows.
 */
export function shellQuoted(words: readonly string[]): string {
    return words.map(shellWord).join(" ");
}
