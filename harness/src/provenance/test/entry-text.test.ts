import { describe, expect, test } from "bun:test";

import { entryCommandLine, entryTemplate, entryText } from "../entry-text.js";

/** The part of each secret that must not stay, thus a value that is cut in half shows. */
const TAIL = "hunter2x9";

const key = `sk-ant-api03-Ab1Cd2Ef3Gh4${TAIL}Ij5`;

/** Values with no blank: each character that ends a word of another grammar stands before the tail. */
const joined = [
    "",
    "//",
    "],",
    "ab,",
    "ab;",
    "ab&",
    "ab|",
    "ab)",
    "ab}",
    "ab]",
    "ab:",
    "ab=",
    "ab@",
    "$",
    "[ab]",
    "ab\\ ",
    "ab\\&",
    "AKIAABCDEFGHIJ123456,",
].map((lead) => lead + TAIL);
const spaced = ["correct horse ", "ab, c; d "].map((lead) => lead + TAIL);
const inDoubleQuotes = (text: string): string => `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

const MARKER = "[REDACTED: a secret and the text behind it]";

/** One form of the list, as the text of a line. Only `start` stays in the entry. */
type Form = {
    readonly name: string;
    readonly start: string;
    readonly open?: string;
    readonly close?: string;
    readonly end?: string;
    readonly values?: readonly string[];
};

const inQuotes = [...joined, ...spaced];
const toLineEnd = [...joined, ...spaced, `ab"${TAIL}`, `ab'${TAIL}`];
const forms: readonly Form[] = [
    { name: "an assignment", start: "PGPASSWORD=", end: " psql -h db" },
    {
        name: "an assignment with a quote in it",
        start: "PGPASSWORD=",
        end: " psql -h db",
        values: [`ab"${TAIL}"`, `ab'${TAIL}'`, `"ab"${TAIL}`, `'a b'\\''${TAIL}'`],
    },
    { name: "an assignment in double quotes", start: "PGPASSWORD=", open: '"', close: '"', end: " psql -h db", values: inQuotes },
    { name: "an assignment with a backslash at its end", start: "PGPASSWORD=", open: '"', close: '"', end: " psql -h db", values: [`${TAIL} b\\\\`] },
    { name: "an assignment with a quote that does not close", start: "export API_KEY=", open: '"', values: spaced },
    { name: "an assignment behind its own quote", start: 'echo "DB_TOKEN="', end: " > .env" },
    { name: "an assignment in quotes behind its own quote", start: 'echo "DB_TOKEN="', open: "'", close: "'", end: " > .env", values: inQuotes },
    { name: "an assignment in three quotes", start: "password = ", open: '"""', close: '"""', end: "\nconnect(password)", values: inQuotes },
    { name: "an assignment in two strings", start: "PGPASSWORD=", open: '"ab""', close: '"', end: " psql -h db", values: inQuotes },
    { name: "an assignment that appends", start: "DB_TOKEN+=", end: " run" },
    { name: "an assignment in single quotes", start: "PGPASSWORD=", open: "'", close: "'", end: " psql -h db", values: inQuotes },
    { name: "an assignment with blanks", start: "password = ", open: '"', close: '"', end: "\nconnect(password)", values: inQuotes },
    { name: "an arrow of R", start: "api_key <- ", open: '"', close: '"', end: "\nconnect(api_key)", values: inQuotes },
    { name: "a global arrow of R", start: "api_key <<- ", open: "'", close: "'", end: "\nconnect(api_key)", values: inQuotes },
    { name: "a chain of arrows of R", start: "key<-api_key<-", open: '"', close: '"', end: "; run(key)", values: inQuotes },
    { name: "an assignment behind an arrow of R", start: "x<<-password=", open: '"', close: '"', end: "; run(x)", values: inQuotes },
    { name: "a pair of a map", start: "{ 'user' => 'ana', 'password' => ", open: "'", close: "'", end: ", 'port' => 5432 }", values: inQuotes },
    { name: "an argument of a function", start: "connect(user = 'ana', password=", open: '"', close: '"', end: ", port=5432)", values: inQuotes },
    { name: "an item of a map", start: 'os.environ["API_KEY"] = ', open: '"', close: '"', end: "; run()", values: inQuotes },
    { name: "an item of a list of R", start: 'cfg[["password"]] <- ', open: '"', close: '"', end: "; run(cfg)", values: inQuotes },
    { name: "an item of a list of R with blanks", start: 'cfg$db[[ "api_token" ]] = ', open: "'", close: "'", end: "; run(cfg)", values: inQuotes },
    { name: "an assignment in one quoted word", start: 'docker run -e "DB_PASSWORD=', close: '"', end: " img", values: inQuotes },
    { name: "a variable after another quoted one", start: 'FLAGS="-v" DB_TOKEN=', end: " run" },
    { name: "a variable in the value of another one", start: 'CMD="DB_TOKEN=', end: ' run"' },
    { name: "a field of JSON", start: '{"user":"ana","password":', open: '"', close: '"', end: ',"port":5432}', values: inQuotes },
    { name: "a field with a number", start: '{"password": ', end: ', "port": 5432}', values: ["1234"] },
    { name: "a field in single quotes", start: "{'password': ", open: "'", close: "'", end: ", 'port': 5432}", values: inQuotes },
    { name: "a header", start: 'curl -H "X-Api-Key: ', close: '"', end: " https://h.org/x.csv", values: [...inQuotes, `ab'${TAIL}`, `ab\\"${TAIL}`] },
    {
        name: "a header in single quotes",
        start: "curl -H 'Authorization: ",
        open: "Token ",
        close: "'",
        end: " https://h.org/x.csv",
        values: [...inQuotes, `ab"${TAIL}`],
    },
    { name: "a header that is joined to its option", start: 'curl -H"X-Api-Key: ', close: '"', end: " https://h.org/x.csv", values: inQuotes },
    {
        name: "a header in the value of an option",
        start: 'wget --header="Authorization: ',
        open: "Token ",
        close: '"',
        end: " https://h.org/x.csv",
        values: inQuotes,
    },
    { name: "a line of YAML", start: "db:\n  password: ", end: "\n  user: ana", values: toLineEnd },
    { name: "a line of YAML in quotes", start: "echo 'password: ", end: "\nuser: ana' > c.yml", values: inQuotes },
    { name: "a cookie", start: "GET /\nCookie: ", open: "sid=", end: "\nHost: h.org", values: toLineEnd },
    { name: "an option", start: "mysql --password ", end: " --host db", values: [...joined, `ab"${TAIL}"`] },
    { name: "an option in quotes", start: "mysql --password ", open: '"', close: '"', end: " --host db", values: inQuotes },
    { name: "an option in a list", start: 'run(["mysql", "--password", ', open: '"', close: '"', end: ', "--host", "db"])', values: inQuotes },
    { name: "an option with one dash", start: "tool -password ", end: " --host db" },
    { name: "an option with an equals sign", start: "mysql --password=", end: " --host db" },
    { name: "an option in the value of a variable", start: 'FLAGS="--password ', end: ' --host db"' },
    { name: "an option with its value on the next line", start: "mysql --password \\\n  ", end: " --host db" },
    { name: "a user", start: "curl -u ana:", end: " https://h.org/x.csv" },
    { name: "a user behind joined options", start: "curl -sSfu ana:", end: " https://h.org/x.csv" },
    { name: "a user behind the option of a next request", start: "curl -:u ana:", end: " https://h.org/x.csv" },
    { name: "a user that is joined to joined options", start: "curl -kuana:", end: " https://h.org/x.csv" },
    { name: "a user in quotes", start: "curl -u ", open: '"ana:', close: '"', end: " https://h.org/x.csv", values: inQuotes },
    { name: "a user of a domain", start: "curl --ntlm -u ", open: "'CORP\\ana:", close: "'", end: " https://h.org/x.csv", values: inQuotes },
    { name: "a user with a blank", start: "curl -u ", open: '"ana smith:', close: '"', end: " https://h.org/x.csv", values: inQuotes },
    { name: "a user and a password in quotes of their own", start: "curl -u ", open: '"ana":"', close: '"', end: " https://h.org/x.csv", values: inQuotes },
    { name: "a user before a password in quotes", start: "curl -u ana:", open: "'", close: "'", end: " https://h.org/x.csv", values: inQuotes },
    { name: "a user on the next line", start: "curl -u \\\n  ana:", end: " https://h.org/x.csv" },
    { name: "a user that is joined to its option", start: "curl -uana:", end: " https://h.org/x.csv" },
    { name: "a user with an equals sign", start: "curl --user=ana:", end: " https://h.org/x.csv" },
    { name: "a user in quotes with an equals sign", start: "curl --user=", open: '"ana smith:', close: '"', end: " https://h.org/x.csv", values: inQuotes },
    { name: "a user with an apostrophe", start: "curl -u ", open: `"o'neil smith:`, close: '"', end: " https://h.org/x.csv", values: inQuotes },
    { name: "a user in an ANSI string", start: "curl -u $", open: "'ana:", close: "'", end: " https://h.org/x.csv", values: inQuotes },
    { name: "a user with a quoted part", start: "curl -u ana", open: '"b smith":', end: " https://h.org/x.csv" },
    { name: "an option in a list over lines", start: 'run([\n  "mysql",\n  "--password",\n  ', open: '"', close: '"', end: ",\n])", values: inQuotes },
    { name: "a user in a list over lines", start: 'run([\n  "curl",\n  "-u",\n  ', open: '"ana smith:', close: '"', end: ",\n])", values: inQuotes },
    { name: "a user in a list", start: 'run(["curl", "-u", ', open: '"ana:', close: '"', end: ', "https://h.org/x.csv"])', values: inQuotes },
    { name: "a user in the value of a variable", start: 'FLAGS="-u ana:', end: ' -v"' },
    { name: "the user of a proxy", start: "curl -U ana:", end: " https://h.org/x.csv" },
    { name: "the user of a proxy behind joined options", start: "curl -sSfU ana:", end: " https://h.org/x.csv" },
    { name: "the user of a proxy in quotes", start: "curl -U ", open: '"ana:', close: '"', end: " https://h.org/x.csv", values: inQuotes },
    {
        name: "the user of a short proxy option with a blank",
        start: "curl -U ",
        open: '"ana smith:',
        close: '"',
        end: " https://h.org/x.csv",
        values: inQuotes,
    },
    { name: "the password of a short certificate option", start: "curl -sE c.pem:", end: " https://h.org/x.csv" },
    { name: "a cookie", start: "curl -b ", open: '"sid=', close: '"', end: " https://h.org/x.csv", values: inQuotes },
    { name: "the user of a proxy with a blank", start: "curl --proxy-user ", open: '"ana smith:', close: '"', end: " https://h.org/x.csv", values: inQuotes },
    { name: "the password of a certificate", start: "curl --cert c.pem:", end: " https://h.org/x.csv" },
    {
        name: "the password of a certificate for a proxy",
        start: "curl --proxy-cert=",
        open: "'my c.pem:",
        close: "'",
        end: " https://h.org/x",
        values: inQuotes,
    },
    { name: "a shared secret of an option", start: "curl --httpsig-key ", open: '"', close: '"', end: " https://h.org/x.csv", values: inQuotes },
    ...["-x ", "-sx", "--proxy ", '--proxy="', "--preproxy ", "--socks5-hostname '"].map((option) => ({
        name: `the password of the address of a proxy behind ${option}`,
        start: `curl ${option}ana:`,
        close: "@p.org:8080",
        end: `${option.at(-1) === "=" || option.endsWith(" ") || option.endsWith("x") ? "" : (option.at(-1) ?? "")} https://h.org/x.csv`,
        values: [TAIL, `ab,${TAIL}`, `ab:${TAIL}`],
    })),
    { name: "a parameter of a URL", start: "curl https://h.org/run?token=", end: " -o x.csv" },
    {
        name: "a password of a URL",
        start: "curl https://ana:",
        close: "@h.org/x.csv",
        end: " -o x.csv",
        values: [TAIL, `ab,${TAIL}`, `ab;${TAIL}`, `AKIAABCDEFGHIJ123456-${TAIL}`, `${"ab.".repeat(300)}${TAIL}`],
    },
    {
        name: "a password of a URL whose user has a secret name",
        start: "git clone https://x-access-token:",
        close: "@h.org/a/b",
        end: " && cd b",
        values: [TAIL],
    },
    {
        name: "a password of a URL whose user has an apostrophe",
        start: "curl https://o'",
        open: "neil:",
        close: "@h.org/x.csv",
        end: " -o x.csv",
        values: [TAIL],
    },
    { name: "a connection string", start: "psql ", open: "postgres://ana:", close: "@db/x", end: " -c 'select 1'", values: [TAIL] },
    { name: "a key", start: "use ", end: " for it", values: [key, `sk-ant-api03-Ab1Cd2Ef3Gh4\n${TAIL}Ij5Kl6Mn7Op8`] },
    { name: "a private key", start: "echo '", open: "-----BEGIN PRIVATE KEY-----\n", close: "\n-----END PRIVATE KEY-----", end: "' > k", values: spaced },
];

const lineOf = ({ start, open = "", close = "", end = "" }: Form, value: string): string => start + open + value + close + end;
const inShells = (line: string): string[] => [
    line,
    `bash -c ${inDoubleQuotes(line)}`,
    `ssh h ${inDoubleQuotes(`bash -c ${inDoubleQuotes(line)}`)}`,
    // The two usual ways to put a single quote between single quotes.
    `ssh h '${line.replaceAll("'", "'\\''")}'`,
    `bash -c '${line.replaceAll("'", `'"'"'`)}'`,
];
const words = (text: string): string[] =>
    [...new Intl.Segmenter("en", { granularity: "word" }).segment(text)].flatMap(({ segment, isWordLike }) => (isWordLike === true ? [segment] : []));

describe("a line keeps the text before its first secret, and nothing behind it (scenario: A password in a command line)", () => {
    test.each(forms.map((form) => [form.name, form] as const))("%s", (_name, form) => {
        for (const value of form.values ?? joined) {
            for (const text of inShells(`cd /x && ${lineOf(form, value)}`)) {
                const shown = entryText(text);
                const before = shown.slice(0, -MARKER.length);
                expect({ shown, isStart: text.startsWith(before) && shown.endsWith(MARKER) }).toEqual({ shown, isStart: true });
                expect({ shown, holds: before.includes(TAIL) || before.includes("1234") }).toEqual({ shown, holds: false });
                expect({ shown, missing: words(`cd x ${form.start}`).filter((word) => !before.includes(word)) }).toEqual({ shown, missing: [] });
            }
        }
    });

    test("a user and its password go in each spelling of the option (scenario: A password in a command line)", () => {
        const quotes = ["", '"', "'", "`"];
        const joints = [" ", "  ", ", ", ",", ",\n    ", "\n    ", " \\\n  "];
        const users = ["ana", "ana smith", "CORP\\ana", "ana@h.org", "$(cat https://h.org/u)"];
        const joined = quotes.flatMap((quote) => ["-u", "-su", "--user="].map((option) => ({ start: quote + option, quote })));
        const apart = quotes.flatMap((first) =>
            ["-u", "-su", "--user"].flatMap((option) =>
                joints.flatMap((joint) => quotes.map((quote) => ({ start: first + option + first + joint + quote, quote }))),
            ),
        );
        const items = ["-u", "--user"].flatMap((option) => quotes.map((quote) => ({ start: `${option}\n  - ${quote}`, quote })));
        const leaks: string[] = [];
        for (const { start, quote } of [...joined, ...apart, ...items]) {
            for (const user of users) {
                if (quote === "" && user.includes(" ")) continue;
                for (const text of inShells(`run curl ${start}${user}:${TAIL}${quote} x`)) {
                    const shown = entryText(text);
                    if (shown.includes(TAIL) || !shown.includes("curl")) leaks.push(`${text} => ${shown}`);
                }
            }
        }
        expect(leaks).toEqual([]);
    });

    // One test for each first secret: all pairs in one test come near the time limit on the machine of the CI.
    test.each(forms.map((form) => [form.name, form] as const))(
        "no second secret leaves a part of one behind %s (scenario: Two secrets in one line)",
        (_name, one) => {
            const first = "first8k3";
            const start = lineOf({ ...one, end: "" }, (one.values?.[0] ?? TAIL).replaceAll(TAIL, first));
            const leaks: string[] = [];
            for (const other of forms) {
                for (const separator of [" ", ";", ",", "&&", "|", "\n"]) {
                    for (const value of new Set([other.values?.[0] ?? TAIL, other.values?.at(-1) ?? TAIL])) {
                        const text = start + separator + lineOf(other, value);
                        const shown = entryText(text);
                        if ([TAIL, first, "1234"].some((part) => shown.includes(part))) leaks.push(`${text} => ${shown}`);
                    }
                }
            }
            expect(leaks).toEqual([]);
        },
    );
});

describe("a command keeps the count of its words, and only the word with a secret loses text (scenario: A secret in one word)", () => {
    const anywhere = [...joined, ...spaced, `ab"${TAIL}`, `ab'${TAIL}`, `ab\n${TAIL}`];

    test.each<[string, (value: string) => string[], string[]]>([
        ["the word after an option", (value) => ["db", "--password", value, "x"], ["db", "--password", MARKER, "x"]],
        ["the word after an option with one dash", (value) => ["db", "-password", value, "x"], ["db", "-password", MARKER, "x"]],
        ["an option with an equals sign", (value) => ["db", `--password=${value}`, "x"], ["db", `--password=${MARKER}`, "x"]],
        ["a variable", (value) => ["env", `PGPASSWORD=${value}`, "psql"], ["env", `PGPASSWORD=${MARKER}`, "psql"]],
        ["a value with an equals sign", (value) => ["env", `PGPASSWORD==${value}`, "psql"], ["env", `PGPASSWORD=${MARKER}`, "psql"]],
        ["a header", (value) => ["curl", "-H", `X-Api-Key: ${value}`, "u"], ["curl", "-H", `X-Api-Key:${MARKER}`, "u"]],
        ["a joined header", (value) => ["curl", `-HX-Api-Key: ${value}`, "u"], ["curl", `-HX-Api-Key:${MARKER}`, "u"]],
        ["a header of an option", (value) => ["wget", `--header=X-Api-Key: ${value}`, "u"], ["wget", `--header=X-Api-Key:${MARKER}`, "u"]],
        ["the word after -u", (value) => ["curl", "-u", `ana:${value}`, "u"], ["curl", "-u", `ana:${MARKER}`, "u"]],
        ["the word after joined options", (value) => ["curl", "-sSfu", `ana b:${value}`, "u"], ["curl", "-sSfu", `ana b:${MARKER}`, "u"]],
        ["a user that is joined to joined options", (value) => ["curl", `-kuana b:${value}`, "u"], ["curl", `-kuana b:${MARKER}`, "u"]],
        ["the word after --user", (value) => ["curl", "--user", `CORP\\ana b:${value}`, "u"], ["curl", "--user", `CORP\\ana b:${MARKER}`, "u"]],
        ["a joined user", (value) => ["curl", `-uana b:${value}`, "u"], ["curl", `-uana b:${MARKER}`, "u"]],
        ["a joined user of a long option", (value) => ["curl", `--user=CORP\\ana b:${value}`, "u"], ["curl", `--user=CORP\\ana b:${MARKER}`, "u"]],
        ["the word after -U", (value) => ["curl", "-U", `ana b:${value}`, "u"], ["curl", "-U", `ana b:${MARKER}`, "u"]],
        ["a joined user of a proxy", (value) => ["curl", `-sUana b:${value}`, "u"], ["curl", `-sUana b:${MARKER}`, "u"]],
        ["the word after --cert", (value) => ["curl", "--cert", `my c.pem:${value}`, "u"], ["curl", "--cert", `my c.pem:${MARKER}`, "u"]],
        ["a password of a URL", () => ["curl", `https://ana:${TAIL}@h.org/x`, "u"], ["curl", `https://ana:${MARKER}`, "u"]],
        ["a key", () => ["x", key, "u"], ["x", MARKER, "u"]],
        ["a key as the user", () => ["curl", "-u", `${key}:`, "u"], ["curl", "-u", MARKER, "u"]],
        ["a line for another machine", (value) => ["ssh", "h", `db --password ${value}`], ["ssh", "h", `db --password${MARKER}`]],
        ["the program of a shell", (value) => ["bash", "-lc", `PGPASSWORD=${value} psql`, "x"], ["bash", "-lc", `PGPASSWORD=${MARKER}`, "x"]],
        ["a command of one word", (value) => [`PGPASSWORD=${value} psql`], [`PGPASSWORD=${MARKER}`]],
        ["a body of JSON", (value) => ["curl", "-d", `{"n":1,"password":"${value}"}`, "u"], ["curl", "-d", `{"n":1,"password":${MARKER}`, "u"]],
    ])("%s", (_name, argvOf, shown) => {
        for (const value of anywhere) expect(entryCommandLine(argvOf(value))).toEqual(shown);
    });

    test("each option of curl with no value can stand before the user", () => {
        for (const letter of "012346aBfgGhiIjJklLMnNOpqRsSvVZ#") {
            expect(entryCommandLine(["curl", `-${letter}u`, `ana b:${TAIL}`])).toEqual(["curl", `-${letter}u`, `ana b:${MARKER}`]);
            expect(entryText(`curl -s${letter}uana:${TAIL} https://h.org`)).toBe(`curl -s${letter}uana:${MARKER}`);
        }
    });

    // Each option of https://curl.se/docs/manpage.html (8.x) whose value can hold a credential.
    test.each<[string, string, string]>([
        ...["-u", "--user", "-U", "--proxy-user"].map((option): [string, string, string] => [option, "ana:", ""]),
        ...["-E", "--cert", "--proxy-cert"].map((option): [string, string, string] => [option, "c.pem:", ""]),
        ...["-x", "--proxy", "--proxy1.0", "--preproxy", "--socks4", "--socks4a", "--socks5", "--socks5-hostname"].flatMap(
            (option): [string, string, string][] => [
                [option, "ana:", "@p.org:8080"],
                [option, "http://ana:", "@p.org:8080"],
            ],
        ),
        ...["--pass", "--proxy-pass", "--tlspassword", "--proxy-tlspassword", "--oauth2-bearer", "--httpsig-key"].map((option): [string, string, string] => [
            option,
            "",
            "",
        ]),
        ...["-b", "--cookie"].map((option): [string, string, string] => [option, "sid=", ""]),
        ...["-H", "--header", "--proxy-header"].map((option): [string, string, string] => [option, "Authorization: Basic ", ""]),
    ])("%s of curl keeps no part of its secret (%s)", (option, lead, end) => {
        const value = `${lead}${TAIL}${end}`;
        const spellings = [[option, value], ...(option.startsWith("--") ? [[`${option}=${value}`]] : [[option + value], [`-sS${option.slice(1)}`, value]])];
        for (const spelling of spellings) {
            const argv = ["curl", ...spelling, "https://h.org/x.csv"];
            const shown = entryCommandLine(argv);
            expect({ shown, isCut: !shown.join(" ").includes(TAIL) }).toEqual({ shown, isCut: true });
            expect([shown.length, shown[0], shown.at(-1)]).toEqual([argv.length, "curl", argv.at(-1)]);
            for (const text of [argv.join(" "), `curl ${spelling.map((word) => `"${word}"`).join(" ")} x`, JSON.stringify(argv)]) {
                const line = entryText(text);
                expect({ line, isCut: !line.includes(TAIL) && line.includes("curl") }).toEqual({ line, isCut: true });
            }
        }
    });

    test.each([
        [["curl", "-Ku", "a:b"]],
        [["curl", "-x", "p.org:8080", "--cert", "c.pem", "--proxy", "http://p.org:8080", "https://h.org:8080/x"]],
        [["bowtie2", "-x", "idx", "-U", "reads.fq", "--rg", "SM:s1"]],
        [["grep", "-E", "chr1:100", "a@b"]],
        [["samtools", "view", "-b", "in.bam", "chr1:100-200"]],
        [["pip", "install", "-U", "git+https://github.com/x/y"]],
        [["bowtie2", "-x", "idx", "-U", "https://h.org/r.fq.gz"]],
        [["tool", "-u", "https://h.org/r.fq.gz"]],
        [["psql", "-U", "${PGUSER:-postgres}"]],
        [["bash", "-c", "curl -O https://h.org/a.bam && samtools view -b a.bam"]],
        [["curl", "-b", "cookies.txt", "-E", "c.pem", "https://h.org/x"]],
        [["libcurl-tool", "-U", "a:b"]],
        [["db", "--password", "--host", "db", "--max-tokens", "5"]],
        [["grep", "password", "a.txt"]],
        [["tool", "-v", "5432:5432", "--name", "ana b"]],
        [["curl", "--user-agent", "Mozilla: 5", "--user-agent=Mozilla x: y"]],
    ])("a command with no secret does not change: %j", (argv) => {
        expect(entryCommandLine(argv)).toEqual(argv);
    });
});

test.each([
    "Rscript a.R --max-tokens 5 --tokenizer bpe && ls -la | grep x",
    'x <- read.csv("data/a.csv"); y = x$token_count; if (a == b) print(y)',
    "curl https://h.org:8080/a@b?format=csv -H 'Accept: text/csv' -o out.csv",
    `The plan: compare ${"ACGT".repeat(10)} with the control, then "summarize" the 'result'.`,
    'python3 -u a.py "" \\\n  --name "ana b"',
    'python3 -u "a.py"\necho "n: 5"',
    "mysql --password --host db",
    "mysql --password  --host db",
    "docker pull h.org/gpu-utils:1.2",
    "tool -Xmu a:b -output c:d --cpu 1:2",
    `curl -u "$NCBI_USER" https://h.org/x.csv -o "a b.csv"`,
    `wget -u "$NCBI_USER" http://h.org/x.csv ftp://h.org/y.csv`,
    "x<-5; y<-x; key<-y",
    "The token was used, and the password is known.",
    'bowtie2 -x "$idx" -U "$reads" --rg-id s1 --rg SM:s1 -S out.sam && echo "ana@h.org"',
    "samtools view -U out.bam -b in.bam chr1:100-200",
    "bowtie2 -x {params.idx} -U {input.reads:q}",
    "bowtie2 -U ${reads:-in.fq} -S out.sam",
    "pip install -U git+ssh://git@github.com/x/y",
    "curl -b cookies.txt -O https://h.org/a.bam && samtools view -b a.bam > b.bam",
    "hisat2 -x idx -U reads.fq 2> log; ssh ana@h.org ls",
    "grep -E 'chr1:100' a.bed",
    "curl -x p.org:8080 --cert c.pem --proxy http://p.org:8080 https://h.org:8080/x",
    "sort -u a.txt | awk -F: '{print $1}'; git push -u origin main",
    "wget http://h.org:8080/x.csv; ssh ana@h.org ls",
    "",
])("a text with no secret does not change: %s", (text) => {
    expect(entryText(text)).toBe(text);
    expect(entryCommandLine([text])).toEqual([text]);
    expect(entryCommandLine(["x", text])).toEqual(["x", text]);
});

test("a setting with the name of a secret loses its value, and each other text of a template loses its secrets", () => {
    const setting = { source: "caller", lines: [3] };
    const render = {
        template: "t@1",
        label: "DE of https://ana:hunter2x9@h/db",
        settings: [
            { ...setting, name: "db_password", value: "hunter2x9" },
            { ...setting, name: "api_token", value: 1234 },
            { ...setting, name: "db_url", value: "https://ana:hunter2x9@h/db" },
            { ...setting, name: "flags", value: ["--password", "hunter2x9", "-v"] },
            { ...setting, name: "genes", value: ["TP53", "BRCA1"] },
            { ...setting, name: "alpha", value: 0.05 },
            { ...setting, name: "paired", value: false },
            { ...setting, name: "token" },
        ],
        overrides: [
            { slot: "db_url", reason: "password=hunter2x9 is the new one" },
            { slot: "token=hunter2x9", reason: "" },
        ],
    };

    const shown = entryTemplate(render);

    expect(shown.settings.map(({ value }) => value)).toEqual([
        MARKER,
        MARKER,
        `https://ana:${MARKER}`,
        ["--password", MARKER, "-v"],
        ["TP53", "BRCA1"],
        0.05,
        false,
        undefined,
    ]);
    expect(shown.overrides).toEqual([
        { slot: "db_url", reason: `password=${MARKER}` },
        { slot: `token=${MARKER}`, reason: "" },
    ]);
    expect({ ...shown, settings: [], overrides: [] }).toEqual({ ...render, label: `DE of https://ana:${MARKER}`, settings: [], overrides: [] });
});

test("a long text costs a time that does not grow with the square of its length", () => {
    const size = 200_000;
    /** For each text. A limit on their sum would fail when the list grows. */
    const LIMIT_MS = 3_000;
    const units = [
        "a",
        "a\\",
        "a ",
        'a="',
        "token=",
        'token="',
        "-u ",
        "-u a:",
        ",-u",
        '-u "a',
        "a\\\n",
        "token: ",
        '"token: ',
        "\\",
        "://a:b",
        "-a ,",
        '-u"',
        '-u""""',
        "-ssssssssss",
        ",-ssssssssssu",
        '"',
        ",",
        "a<-",
        "-u https:",
        "-U a:",
        ',-U"',
        "curl -U a:",
        'curl -U "a',
        "curl -b ",
        ",-x",
        "-x a:b",
        "-x,,,,,,,,",
        ",-ssssssssssx",
        "--proxy-cert ",
    ];
    const secrets = [`-u ana:${TAIL}`, `curl -U ana:${TAIL}`, `curl -b sid=${TAIL}`, `-x ana:${TAIL}@h.org`, `password=${TAIL}`, `https://ana:${TAIL}@h.org`];
    const wrong = units.flatMap((unit) =>
        secrets.flatMap((secret) => {
            const text = `${unit.repeat(size / unit.length)}\n${secret}`;
            const start = process.cpuUsage();
            const shown = entryText(text);
            const { user, system } = process.cpuUsage(start);
            const ms = (user + system) / 1000;
            // The engine gives up on a scan that is too long, and then a secret behind it stays.
            const isLeak = shown.includes(TAIL);
            return isLeak || ms > LIMIT_MS ? [{ unit, secret, isLeak, ms }] : [];
        }),
    );
    expect(wrong).toEqual([]);
}, 60_000);
