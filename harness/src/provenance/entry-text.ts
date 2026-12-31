/**
 * The free texts of an entry in the provenance log. An entry is permanent, thus the rest of a text goes from the start of its first
 * secret on. No rule here looks for the end of a secret: the end depends on the language of the text, and a wrong end leaves a part.
 *
 * The `provenance-recorder` spec has the list of the forms.
 */

import type { DownloadSource } from "../downloads/source.js";
import { isSecretName, redactPrivateKeyBlocks, withoutSecrets } from "../input-sanitization.js";
import type { TemplateRender } from "./types.js";

const MARKER = "[REDACTED: a secret and the text behind it]";

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a name, the characters that can close it, and what puts a value behind it: an assignment or a colon, or only blanks and a separator of a list. A run of the characters of a name has one start, thus the scan is linear. The arrow of R ends with a character of a name, thus a name can start behind it.
const NAME = /(?:(?<![A-Za-z0-9_.-])|(?<=<-))([A-Za-z0-9_.-]+)(?:["'`\\\]\s]*(?:[+?!]?[=:]|<{1,2}-)|(["'`\\\],\s]+)(?!["'`\\\],\s]|--|$))/g;

/** The options of `curl` with no value can stand in one word before the letter of another one, for example `-sSfu`. */
const SHORT = "-[0-46:aBfgGhiIjJklLMnNOpqRsSvVZ#]*";

/** The long options of `curl` with a user or a certificate, a colon, and a password. */
const LONG_PAIR = "--(?:proxy-)?(?:user|cert)";

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the program `curl`, also behind a folder. Other programs have its short options `-U`, `-E`, and `-b` with another meaning, thus those three count only behind this word.
const CURL = /(?<![A-Za-z0-9_.-])curl(?![A-Za-z0-9_-])/i;

/** The options of `curl` with a proxy, whose address can have a user and a password. */
const PROXY = String.raw`(?:${SHORT}x|--(?:(?:pre)?proxy|proxy1\.0|socks4a?|socks5(?:-hostname)?))`;

/** The options of `curl` whose value is a secret, and whose name does not say it. */
const SECRET_OPTIONS: ReadonlySet<string> = new Set(["--oauth2-bearer", "--httpsig-key"]);

/** An option whose value is a name, a character, and a secret. */
type PairOption = {
    /** In a line: the option and the name, up to the character before the secret. */
    readonly inLine: RegExp;
    /** A word that is only the option. */
    readonly word: RegExp;
    /** A word that holds the option and its value. */
    readonly joined: RegExp;
    readonly end: ":" | "=";
};

function pairOption(option: string, joined: string, end: PairOption["end"]): PairOption {
    return {
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- with a quote before it or in it, the name can hold each character, because a line inside another line has quotes of each form. The name is bounded, because the text of one option can hold many others. No group repeats: the engine of Bun gives up on a long text with such a group, and says that nothing matches.
        inLine: new RegExp(
            String.raw`(?<![A-Za-z0-9_-])(?:${option})[\\,\s"'\x60=-]*(?:[^\s${end}"'\x60]{0,500}|(?:(?<=["'\x60](?:${joined}))|[^\s${end}"'\x60]{0,500}["'\x60])[^${end}\n]{0,500})${end}`,
        ),
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- a complete word.
        word: new RegExp(`^(?:${option})$`),
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the start of a word.
        joined: new RegExp(`^(?:${joined})`),
        end,
    };
}

const USER = pairOption(`${SHORT}u|${LONG_PAIR}`, `${SHORT}u|${LONG_PAIR}=`, ":");

/** The user of a proxy or a certificate, and a cookie. A cookie with no `=` is the name of a file. */
const OF_CURL = [pairOption(`${SHORT}[EU]`, `${SHORT}[EU]`, ":"), pairOption(`${SHORT}b`, `${SHORT}b`, "=")];

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the option of a proxy and the user of its address, up to the colon before the password. The two parts are bounded for the same reason as the user of an option.
const PROXY_USER = new RegExp(String.raw`(?<![A-Za-z0-9_-])${PROXY}[\\,\s"'\x60=]*[^\s:/@"'\x60]{0,500}:(?=[^\s@/"'\x60]{1,500}@)`);

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the colon of a web address, which ends no user.
const WEB_COLON = /(?<=https?|ftp):(?=\/\/)/g;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the user of a URL, up to the colon before its password. No part holds a `/`, thus the scans of two URLs do not overlap.
const URL_USER = /:\/\/[^\s:/?#]*:(?=[^\s@/"'`]+@)/;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a word that is only the option of a proxy.
const PROXY_OPTION = new RegExp(`^${PROXY}$`);

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a word that is only the name of an option.
const OPTION = /^-[A-Za-z0-9_.-]+$/;

/** The start of the first secret of a listed form, or `Infinity`. */
function startOfSecret(text: string): number {
    const withoutWebColons = text.replace(WEB_COLON, "_");
    const curl = text.search(CURL);
    const ofCurl = curl < 0 ? "" : withoutWebColons.slice(curl);
    return Math.min(
        startOfKnownFormat(text),
        startOfNamedSecret(text),
        endOfFirst(USER.inLine, withoutWebColons),
        ...OF_CURL.map(({ inLine }) => curl + endOfFirst(inLine, ofCurl)),
        endOfFirst(PROXY_USER, text),
        endOfFirst(URL_USER, text),
    );
}

const isSecret = (name: string): boolean => isSecretName(name) || SECRET_OPTIONS.has(name);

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
        if (isSecret(name) && (blanks === undefined || name.startsWith("-"))) return match.index + whole.length - (blanks?.length ?? 0);
    }
    return Infinity;
}

function endOfFirst(pattern: RegExp, text: string): number {
    const match = pattern.exec(text);
    return match === null ? Infinity : match.index + match[0].length;
}

/** The kernel refuses a text with half of a surrogate pair, and then the log has no entry for the fact. UTF-8 puts U+FFFD in its place. */
function cutAt(text: string, start: number): string {
    return Buffer.from(start === Infinity ? text : text.slice(0, start) + MARKER).toString();
}

/** A text that a person or a model wrote, for example a line of a shell, a program, or prose. */
export function entryText(text: string): string {
    return cutAt(text, startOfSecret(text));
}

/** The start of the secret of a word, when the word or the one before it has the option. */
function startInWord(option: PairOption, before: string, word: string): number {
    const at = option.word.test(before) || option.joined.test(word) ? word.replace(WEB_COLON, "_").indexOf(option.end) : -1;
    return at < 0 ? Infinity : at + 1;
}

/** The words of a command. Each word is a text of its own, thus a secret does not take the other words with it, and their count stays. */
export function entryCommandLine(argv: readonly string[]): string[] {
    const curl = argv.findIndex((word) => CURL.test(word));
    return argv.map((word, index) => {
        const before = argv[index - 1] ?? "";
        if (OPTION.test(before) && isSecret(before) && !word.startsWith("--")) return MARKER;
        const pairs = curl >= 0 && index > curl ? [USER, ...OF_CURL] : [USER];
        const option = PROXY_OPTION.test(before) ? `${before} ` : "";
        return cutAt(word, Math.min(...pairs.map((pair) => startInWord(pair, before, word)), startOfSecret(option + word) - option.length));
    });
}

/** The source of a download. The ledger of the downloads removes only the credentials that a parameter of an address names. */
export function entrySource(source: DownloadSource): DownloadSource {
    return source.kind === "repository" ? source : { ...source, url: entryText(source.url) };
}

/** The facts of a template. A setting with the name of a secret loses its value. */
export function entryTemplate(render: TemplateRender): TemplateRender {
    return {
        ...render,
        label: entryText(render.label),
        settings: render.settings.map((setting) => ({ ...setting, value: settingValue(setting) })),
        overrides: render.overrides.map(({ slot, reason }) => ({ slot: entryText(slot), reason: entryText(reason) })),
    };
}

function settingValue({ name, value }: TemplateRender["settings"][number]): TemplateRender["settings"][number]["value"] {
    if (value === undefined) return undefined;
    if (isSecretName(name)) return MARKER;
    if (typeof value === "string") return entryText(value);
    return Array.isArray(value) ? entryCommandLine(value) : value;
}
