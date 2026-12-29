/**
 * The free texts of an entry in the provenance log. An entry is permanent, thus the rest of a text goes from the start of its first
 * secret on. No rule here looks for the end of a secret: the end depends on the language of the text, and a wrong end leaves a part.
 *
 * The `provenance-recorder` spec has the list of the forms.
 */

import { isSecretName, redactPrivateKeyBlocks, withoutSecrets } from "../input-sanitization.js";
import type { TemplateRender } from "./types.js";

const MARKER = "[REDACTED: a secret and the text behind it]";

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a name, the characters that can close it, and what puts a value behind it: an assignment or a colon, or only blanks and a separator of a list. A run of the characters of a name has one start, thus the scan is linear. The arrow of R ends with a character of a name, thus a name can start behind it.
const NAME = /(?:(?<![A-Za-z0-9_.-])|(?<=<-))([A-Za-z0-9_.-]+)(?:["'`\\\]\s]*(?:[+?!]?[=:]|<{1,2}-)|(["'`\\\],\s]+)(?!["'`\\\],\s]|--|$))/g;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the user of a `-u` or `--user` option, up to the colon before its password. With a quote before it or in it, the user can hold each character, because a line inside another line has quotes of each form. The user is bounded, because the text of one option can hold many others. No group repeats: the engine of Bun gives up on a long text with such a group, and says that nothing matches.
const OPTION_USER = /(?<![A-Za-z0-9_-])(?:-u|--user)[\\,\s"'`=-]*(?:[^\s:"'`]{0,500}|(?:(?<=["'`](?:-u|--user=))|[^\s:"'`]{0,500}["'`])[^:\n]{0,500}):/;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the colon of a web address, which ends no user.
const WEB_COLON = /(?<=https?|ftp):(?=\/\/)/g;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the user of a URL, up to the colon before its password. No part holds a `/`, thus the scans of two URLs do not overlap.
const URL_USER = /:\/\/[^\s:/?#]*:(?=[^\s@/"'`]+@)/;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a word that holds the option `-u` or `--user` and its user.
const WORD_WITH_USER = /^(?:-u|--user=)/;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a word that is only the name of an option.
const OPTION = /^-[A-Za-z0-9_.-]+$/;

/** The start of the first secret of a listed form, or `Infinity`. */
function startOfSecret(text: string): number {
    return Math.min(startOfKnownFormat(text), startOfNamedSecret(text), endOfFirst(OPTION_USER, text.replace(WEB_COLON, "_")), endOfFirst(URL_USER, text));
}

/** The first place where the text and its copy with markers differ: a marker is at the start of its secret. */
function startOfKnownFormat(text: string): number {
    const redacted = redactPrivateKeyBlocks(withoutSecrets(text));
    if (redacted === text) return Infinity;
    let at = 0;
    while (text[at] === redacted[at]) at++;
    return at;
}

/** Only an option has its value behind a blank. */
function startOfNamedSecret(text: string): number {
    for (const match of text.matchAll(NAME)) {
        const [whole, name = "", blanks] = match;
        // A value can start with a character that also separates it from its option, thus none of the blanks stays.
        if (isSecretName(name) && (blanks === undefined || name.startsWith("-"))) return match.index + whole.length - (blanks?.length ?? 0);
    }
    return Infinity;
}

function endOfFirst(pattern: RegExp, text: string): number {
    const match = pattern.exec(text);
    return match === null ? Infinity : match.index + match[0].length;
}

function cutAt(text: string, start: number): string {
    return start === Infinity ? text : text.slice(0, start) + MARKER;
}

/** A text that a person or a model wrote, for example a line of a shell, a program, or prose. */
export function entryText(text: string): string {
    return cutAt(text, startOfSecret(text));
}

/** The words of a command. Each word is a text of its own, thus a secret does not take the other words with it, and their count stays. */
export function entryCommandLine(argv: readonly string[]): string[] {
    return argv.map((word, index) => {
        const before = argv[index - 1] ?? "";
        if (OPTION.test(before) && isSecretName(before) && !word.startsWith("--")) return MARKER;
        const hasUser = before === "-u" || before === "--user" || WORD_WITH_USER.test(word);
        const colon = hasUser ? word.indexOf(":") : -1;
        return cutAt(word, Math.min(colon < 0 ? Infinity : colon + 1, startOfSecret(word)));
    });
}

/** The facts of a template. A setting with the name of a secret loses its value. */
export function entryTemplate(render: TemplateRender): TemplateRender {
    return {
        ...render,
        settings: render.settings.map((setting) => ({ ...setting, value: settingValue(setting) })),
        overrides: render.overrides.map(({ slot, reason }) => ({ slot, reason: entryText(reason) })),
    };
}

function settingValue({ name, value }: TemplateRender["settings"][number]): TemplateRender["settings"][number]["value"] {
    if (value === undefined) return undefined;
    if (isSecretName(name)) return MARKER;
    if (typeof value === "string") return entryText(value);
    return Array.isArray(value) ? entryCommandLine(value) : value;
}
