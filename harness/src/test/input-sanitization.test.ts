import { describe, expect, it } from "bun:test";

import { parseUnknownRecord } from "../lib/unknown-containers.js";
import {
    normalizeUnicode,
    redactSecretAssignments,
    redactSecretFields,
    redactSecretForms,
    redactSecrets,
    redactSplitSecrets,
    stripNulCharacters,
} from "../input-sanitization.js";

describe("redactSecrets", () => {
    const cases: ReadonlyArray<{ label: string; secret: string }> = [
        { label: "AWS access key", secret: "AKIAIOSFODNN7EXAMPLE" },
        { label: "Anthropic API key", secret: "sk-ant-api03-abcdefghij1234567890XYZ" },
        { label: "OpenAI API key", secret: "sk-abcdefghij1234567890XYZ0" },
        {
            label: "GitHub token",
            secret: "ghp_0123456789abcdefghij0123456789abcdef",
        },
        {
            label: "JWT",
            secret: "eyJhbGciOiJIUzI1NiI.eyJzdWIiOiIxMjM0NTY3.SflKxwRJSMeKKF2QT4f",
        },
        { label: "Bearer token", secret: "Bearer abcdef1234567890XYZ" },
        {
            label: "DB connection string",
            secret: "postgres://user:s3cr3t@db.internal:5432/cortex",
        },
        { label: "connection string with a driver", secret: "mongodb+srv://user:s3cr3t@db.internal/cortex" },
        { label: "connection string over TLS", secret: "rediss://user:s3cr3t@db.internal:6380" },
    ];

    for (const { label, secret } of cases) {
        it(`redacts a ${label}`, () => {
            const out = redactSecrets(`my key is ${secret} ok`);
            expect(out).toContain("[REDACTED:");
            expect(out).not.toContain(secret);
        });
    }

    it("leaves a 40-nucleotide DNA sequence unredacted", () => {
        const dna = "ACGT".repeat(10);
        expect(dna).toHaveLength(40);
        expect(redactSecrets(`sequence: ${dna}`)).toBe(`sequence: ${dna}`);
    });

    it("leaves a 40-residue protein sequence unredacted", () => {
        const protein = "ACDEFGHIKLMNPQRSTVWY".repeat(2);
        expect(protein).toHaveLength(40);
        expect(redactSecrets(`protein: ${protein}`)).toBe(`protein: ${protein}`);
    });
});

describe("the form of a text with no secret", () => {
    it("scenario: A text with no secret keeps its form", () => {
        const name = "Zellgro\u0308\u00dfe U\u0308bersicht.csv";

        for (const redact of [redactSecrets, redactSplitSecrets]) {
            expect(redact(name)).toBe(name);
            expect(redact(name.normalize("NFC"))).toBe(name.normalize("NFC"));
        }
    });

    it("a key beside a decomposed accent is removed, and the text around it keeps its form", () => {
        const text = (key: string): string => `Schlu\u0308ssel ${key} fu\u0308r Proben`;

        expect(redactSecrets(text("sk-ant-api03-123456789012345678901234"))).toBe(text("[REDACTED: Anthropic API Key]"));
    });
});

describe("two secrets that overlap", () => {
    it("scenario: Two secrets that overlap", () => {
        const text = "see postgres://user:s3cr3t@db.internal/sk-ant-api03-123456789012345678901234 now";

        expect(redactSecrets(text)).toBe("see [REDACTED: Connection String] now");
    });
});

describe("redactSecrets and the word bearer", () => {
    it("keeps a bearer of a mutation, and removes a token", () => {
        for (const kept of ["She is a bearer of the BRCA1 mutation.", "Bearer of three risk alleles", "the bearer protein p53"]) {
            expect(redactSecrets(kept)).toBe(kept);
        }
        expect(redactSecrets("Authorization: Bearer a1b2c3d4")).toBe("Authorization: [REDACTED: Bearer Token]");
        expect(redactSecrets("bearer abcdefghijklmnopqrstuvwxyz")).toBe("[REDACTED: Bearer Token]");
    });
});

/** Keys with the lengths and the alphabets of the real formats. Each one is random, and none of them ever worked. */
const REAL_FORMS: ReadonlyArray<{ readonly name: string; readonly key: string }> = [
    { name: "AWS Access Key", key: ["AKIA", "Q3EGR7ZT5LWN2XKD"].join("") },
    {
        name: "Anthropic API Key",
        key: ["sk-ant-", "api03-", "Vt9KqZ2xLw7RbNfY4mHc8JpGd3TsXe6UaQ1oWi5Bv0CzMnEkPrDyFlSgAuIhOjT7R2wK9xQ4bZ6nL1cV8mJ3pY5tHdXsAA"].join(""),
    },
    { name: "OpenAI API Key", key: ["sk-", "p7QxZ3mKd9VtR2wLb6YhN4cJf8GsT1aXe5UoWi0BvCzMnEkP"].join("") },
    { name: "OpenAI API Key", key: ["sk-", "proj-", "h4Rk9_WzT2xQm7Lb-Vn3YcJ8pGd5SfXe1UaKoWi6BvCz0MnEtPrDyHlSgAuIqOj4"].join("") },
    { name: "GitHub Token", key: ["ghp_", "x7Kq2ZmR9tLw4VbN8cYh3JpGd6TsXe1UaWo5"].join("") },
    {
        name: "JWT Token",
        key: ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJzdWIiOiJ1LTE3IiwiaWF0IjoxNzY2NDgwMDAwfQ", "k3Rz9XwQ7mVb2TnLp5YhJ8cGd1SfKe4UaWo6BvCzM0E"].join("."),
    },
    { name: "Bearer Token", key: `Bearer ${["q8Zt3Kx6", "Rw1Lm9Vb4Nc7Yh2Jp5Gd"].join("")}` },
];

const GAPS: ReadonlyArray<{ readonly name: string; readonly gap: string }> = [
    { name: "a space", gap: " " },
    { name: "a line end", gap: "\n" },
    { name: "a no-break space", gap: "\u00a0" },
    { name: "a zero-width space", gap: "\u200b" },
    { name: "a soft hyphen", gap: "\u00ad" },
    { name: "a blank Braille pattern", gap: "\u2800" },
    { name: "a blank note head", gap: "\u{1D159}" },
];

const REAL_JWT = [
    "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6Ik5rRTJ",
    "eyJpc3MiOiJodHRwczovL3RlbmFudC5leGFtcGxlLmNvbS8iLCJzdWIiOiJhdXRoMHw2NWExZjIiLCJhdWQiOlsiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20iXSwiaWF0IjoxNzY2NDgwMDAwLCJleHAiOjE3NjY1NjY0MDAsInNjb3BlIjoib3BlbmlkIHByb2ZpbGUgZW1haWwifQ",
    "k3Rz9XwQ7mVb2TnLp5YhJ8cGd1SfKe4UaWo6BvCzM0Ek3Rz9XwQ7mVb2TnLp5YhJ8cGd1SfKe4UaWo6BvCzM0E",
].join(".");

function redactBoth(text: string): string {
    return redactSecrets(redactSplitSecrets(text));
}

function groupsOf(key: string, size: number, gap: string): string {
    const groups: string[] = [];
    for (let at = 0; at < key.length; at += size) groups.push(key.slice(at, at + size));
    return groups.join(gap);
}

describe("redactSplitSecrets", () => {
    for (const { name: gapName, gap } of GAPS) {
        it(`removes a key of each format that ${gapName} splits at any place, up to its last 16 characters`, () => {
            for (const { name, key } of REAL_FORMS) {
                const first = name === "Bearer Token" ? "Bearer ".length + 8 : 1;
                const last = name === "AWS Access Key" ? key.length - 1 : key.length - 16;
                for (let at = first; at <= last; at++) {
                    const out = redactBoth(`Use ${key.slice(0, at)}${gap}${key.slice(at)} for the upload.`);
                    expect({ name, at, out }).toEqual({ name, at, out: `Use [REDACTED: ${name}] for the upload.` });
                }
            }
        });
    }

    for (const sentence of [
        "these words stand right after BRCA1",
        "then BRCA1 and KRAS4 were found",
        "hello world",
        "DESeq2 ran on GRCh38",
        "SARS-CoV-2 reads",
        "GSE12345 is the study",
        "which cells carry TP53, CDK4, and log2FC > 1?",
    ]) {
        it(`keeps the sentence after a key: ${sentence}`, () => {
            for (const { name, key } of REAL_FORMS) {
                expect(redactBoth(`${key} ${sentence}`)).toBe(`[REDACTED: ${name}] ${sentence}`);
                if (name !== "Bearer Token") expect(redactBoth(`${key.slice(0, 12)} ${key.slice(12)} ${sentence}`)).toBe(`[REDACTED: ${name}] ${sentence}`);
                const firstWord = sentence.split(" ", 1)[0] ?? "";
                // A name of the size of the groups has the form of one more group.
                for (const size of [4, 5, 6, 10].filter((each) => each !== firstWord.length))
                    expect(redactBoth(`${groupsOf(key, size, " ")} ${sentence}`)).toEndWith(` ${sentence}`);
            }
        });
    }

    it("does not complete a short text with an ordinary word", () => {
        expect(redactBoth("sk-Ab12c De34f Gh56i hello")).toBe("sk-Ab12c De34f Gh56i hello");
        expect(redactBoth("sk-Ab12c De34f Gh56i K1l2M these words stand right after BRCA1")).toBe(
            "[REDACTED: OpenAI API Key] these words stand right after BRCA1",
        );
    });

    for (const size of [5, 10]) {
        it(`removes a key that is written in groups of ${size}, to its last whole group`, () => {
            for (const { name, key } of REAL_FORMS) {
                const out = redactBoth(`key: ${groupsOf(key, size, " ")}`);
                expect(out).toStartWith(`key: [REDACTED: ${name}]`);
                // A last group of capitals or small letters only can be a word.
                expect(out.length - `key: [REDACTED: ${name}]`.length).toBeLessThan(size);
            }
        });
    }

    it("removes a JWT of a real length, with the split in each of its parts", () => {
        for (const at of [10, 120, 250, REAL_JWT.length - 20]) {
            expect(redactBoth(`Use ${REAL_JWT.slice(0, at)} ${REAL_JWT.slice(at)}.`)).toBe("Use [REDACTED: JWT Token].");
        }
    });

    it("removes a key that is longer than the part whose shape it reads", () => {
        const body = "h4Rk9WzT2xQm7LbVn3YcJ8pGd5SfXe1UaKoWi6BvCz0MnEtPrDyHlSgAuIqOj4".repeat(4);
        expect(redactBoth(`sk-ant-${body.slice(0, 3)} ${body.slice(3)} now`)).toBe("[REDACTED: Anthropic API Key] now");
    });

    it("removes a split bearer token in each case of the word, and keeps names after it", () => {
        for (const token of [
            "Bearer a1b2c3d4 e5f6a7b8",
            "BEARER a1b2c3d4e5 f6g7h8i9j0",
            "bearer 0123456789abcdef 0123456789abcdef",
            "bearer q8Zt3Kx6 Rw1Lm9Vb4Nc7Yh2Jp5Gd",
            "Bearer 12345678 abcdef01 23456789 abcdef01",
            "Bearer\u200bq8Zt3Kx6Rw1Lm9Vb4Nc7Yh2Jp5Gd",
        ]) {
            expect(redactBoth(`${token} now`)).toBe("[REDACTED: Bearer Token] now");
        }
        // One character under the least length of a split token: a list of names has the same form.
        expect(redactSplitSecrets("bearer a1b2c3d4 e5f6a7b")).toBe("bearer a1b2c3d4 e5f6a7b");
        expect(redactBoth("a bearer of ghp_x7Kq2ZmR9tLw4VbN8cYh3 JpGd6TsXe1UaWo5")).toBe("a bearer of [REDACTED: GitHub Token]");
        expect(redactBoth("a bearer of AKIAQ3EG R7ZT5LWN2XKD")).toBe("a bearer of [REDACTED: AWS Access Key]");
    });

    it("removes a split AWS key of the exact length only, with a digit", () => {
        expect(redactSplitSecrets("AKIAQ3EGR7 ZT5LWN2XKD")).toBe("[REDACTED: AWS Access Key]");
        for (const kept of ["AKIAQ3EGR7 ZT5LWN2XK", "AKIAQ3EGR7 ZT5LWN2XKDQ", "AKIAQHEGRW ZTYLWNEXKD"]) expect(redactSplitSecrets(kept)).toBe(kept);
    });

    it("finds a key behind an invisible character that joins it to a word", () => {
        const { key } = REAL_FORMS[4] ?? { key: "" };
        expect(redactSplitSecrets(`token\u200b${key.slice(0, 20)}\u200b${key.slice(20)}`)).toBe("token\u200b[REDACTED: GitHub Token]");
    });

    for (const { name: gapName, gap } of GAPS) {
        it(`removes a connection string whose password ${gapName} splits`, () => {
            const passwords = [
                `s3${gap}cr3t`,
                `${gap}pass`,
                `a${gap}b${gap}c${gap}d`,
                `1234${gap}pass`,
                `12345!${gap}pass`,
                `12-ab${gap}cd`,
                `"my${gap}p@ss"`,
                `${gap}'my${gap}pass'`,
            ];
            for (const scheme of ["postgres", "rediss", "mongodb+srv", "postgresql+psycopg_2"]) {
                for (const password of passwords) {
                    const out = redactBoth(`Load from ${scheme}://admin:${password}@db.internal:5432/x now`);
                    expect({ scheme, password, out }).toEqual({ scheme, password, out: "Load from [REDACTED: Connection String] now" });
                }
            }
        });
    }

    it("removes a connection string with a gap at a side of its slashes, a hidden character in its scheme, or a port before it", () => {
        for (const secret of ["redis ://u:pass@h", "redis:// u:pass@h", "post\u200bgres://admin:secret@db/x"]) {
            expect(redactBoth(`Load from ${secret} now`)).toBe("Load from [REDACTED: Connection String] now");
        }
        expect(redactSplitSecrets("redis://localhost:6379 and postgres://admin:hunt er2@db/x")).toBe(
            "redis://localhost:6379 and [REDACTED: Connection String]",
        );
    });

    it("keeps normal text", () => {
        for (const kept of [
            "sk-learn pipeline with many steps and 3 folds",
            "sk-mel-28 a375 WM266-4 Hs294T SK-BR-3 cells",
            "sk-mel-28 GRCh38 DESeq2 log2FC TP53 scRNA CD8",
            "risks k-means with 20 clusters on GSE12345 and hg38",
            "AKIALLGHTV DDEERRKKLM NNPPQQRRSS",
            "AKIA LLGH TVDD 61 EERR KKLM",
            "ghp_ tokens are used to authenticate a user in GitHub Actions v2",
            "a bearer of the BRCA1 and TP53 variants in GRCh38",
            "bearer log2FC DESeq2 scRNA GRCh38 mRNA",
            "redis://localhost:6379 and ask bob@lab.org",
            "redis://localhost:6379 bob@lab.org",
            "redis://cache.lab.org:6379 bob@lab.org",
            "redis://host:6379, ask bob@lab.org",
            "redis://cache:6379/0 bob@lab.org",
            "redis://cache:6379 or ask bob@lab.org",
            "postgres://db/results holds it, note: ask bob@lab.org",
            "ACGTACGTAC GTACGTACGT ACGTACGTAC GTACGTACGT",
            "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645 \u{1F468}\u200d\u{1F52C}",
        ]) {
            expect(redactSplitSecrets(kept)).toBe(kept);
        }
    });

    // The time limit of the test is longer than the one of the processor. Else a slow machine ends the test before the check.
    it.each(["sk- sk-ant- eyJ. ghp_ AKIA Bearer redis://u: ", "sk-", "eyJ ", "eyJ-", "eyJ aaaaaaaaaa.", "redis://u:", "sk-Ab Ab-Cd Ab-Cd Ab-Cd Ab-Cd Ab-Cd "])(
        "reads a long text of %j in a time that does not grow with the square of its length",
        (unit) => {
            // The time of the processor, because the wall clock also counts the other programs of the machine.
            const start = process.cpuUsage();
            redactSplitSecrets(unit.repeat(200_000 / unit.length));
            expect(process.cpuUsage(start).user / 1_000).toBeLessThan(2_000);
        },
        30_000,
    );
});

describe("normalizeUnicode", () => {
    const BELL = String.fromCharCode(0x07); // C0 control
    const DEL = String.fromCharCode(0x7f); // DEL / start of C1 range
    const COMBINING_ACUTE = String.fromCharCode(0x0301);
    const E_ACUTE = String.fromCharCode(0x00e9); // precomposed "é"

    it("strips a C0 control character", () => {
        expect(normalizeUnicode(`a${BELL}b`)).toBe("ab");
    });

    it("strips a DEL control character", () => {
        expect(normalizeUnicode(`a${DEL}bc`)).toBe("abc");
    });

    it("NFC-normalizes a decomposed sequence", () => {
        expect(normalizeUnicode(`e${COMBINING_ACUTE}`)).toBe(E_ACUTE);
    });

    it("leaves newline and tab intact", () => {
        expect(normalizeUnicode("a\nb\tc")).toBe("a\nb\tc");
    });
});

describe("stripNulCharacters", () => {
    const NUL = String.fromCharCode(0);

    it("removes every NUL from a string", () => {
        expect(stripNulCharacters(`MAGIC${NUL}rest${NUL}${NUL}end`)).toBe("MAGICrestend");
    });

    it("leaves a string with no NUL untouched", () => {
        expect(stripNulCharacters("plain\ttext\nhere")).toBe("plain\ttext\nhere");
    });

    it("keeps the other control characters a tool result may legitimately carry", () => {
        // Unlike `normalizeUnicode`, this strips ONE character — an ANSI escape or
        // a form feed in captured stdout is content, and storage accepts it.
        const ESC = String.fromCharCode(0x1b);
        expect(stripNulCharacters(`a${ESC}[0mb`)).toBe(`a${ESC}[0mb`);
    });
});

describe("redactSecretFields", () => {
    it("replaces the value of a secret field at depth, in an object and in an array", () => {
        const out = redactSecretFields({
            cmd: "run",
            env: { GITHUB_TOKEN: "ghp_value", PATH: "/bin" },
            list: [{ db_password: "hunter2" }, { name: "ana" }],
        });
        expect(JSON.stringify(out)).not.toContain("ghp_value");
        expect(JSON.stringify(out)).not.toContain("hunter2");
        expect(out).toMatchObject({ cmd: "run", env: { PATH: "/bin" }, list: [{}, { name: "ana" }] });
    });

    it("matches a name with the case, underscore, and hyphen removed", () => {
        const out = redactSecretFields({ "x-api-key": "a", Private_Key: "b", Authorization: "c", credentials: { user: "d" }, ACCESS_KEY: "e" });
        expect(Object.values(parseUnknownRecord(out) ?? {}).every((value) => typeof value === "string" && value.startsWith("[REDACTED:"))).toBe(true);
    });

    it("keeps a name that holds a secret word without an end on it", () => {
        const input = { max_tokens: 100, tokenizer: "bpe", tokenCount: 7, sequence: "ACGT".repeat(10), secretary: "ana" };
        expect(redactSecretFields(input)).toEqual(input);
    });

    it("does not change its input", () => {
        const input = { env: { API_TOKEN: "abc" } };
        redactSecretFields(input);
        expect(input).toEqual({ env: { API_TOKEN: "abc" } });
    });

    it("replaces the element after a secret --name element of an array", () => {
        const input = ["db", "--password", "hunter2", "--api-key", "k123", "--host", "x", "--db_token", "--next"];
        expect(redactSecretFields({ argv: input })).toEqual({
            argv: ["db", "--password", "[REDACTED: Secret Flag]", "--api-key", "[REDACTED: Secret Flag]", "--host", "x", "--db_token", "--next"],
        });
        expect(input[2]).toBe("hunter2");
    });

    it("replaces the password of the element after -u or --user of an array", () => {
        expect(redactSecretFields(["curl", "-u", "ana:hunter3", "--user", "bob:hunter4:x", "-u", "carl"])).toEqual([
            "curl",
            "-u",
            "ana:[REDACTED: Password]",
            "--user",
            "bob:[REDACTED: Password]",
            "-u",
            "carl",
        ]);
    });

    it("keeps an array with no secret flag, and an element after a flag with no secret name", () => {
        const argv = ["run", "--verbose", "yes", "--max-tokens", "100", "-p", "5432", "password"];
        expect(redactSecretFields(argv)).toEqual(argv);
    });
});

describe("redactSecretAssignments", () => {
    it("replaces the value of an assignment whose name ends with a secret word", () => {
        const out = redactSecretAssignments("export API_KEY=abc123 && AWS_SECRET_ACCESS_KEY='s3cr3t value' run --token=xyz");
        expect(out).not.toContain("abc123");
        expect(out).not.toContain("s3cr3t");
        expect(out).not.toContain("xyz");
        expect(out).toContain("API_KEY=[REDACTED:");
        expect(out).toContain("&& ");
    });

    it("replaces the value of a quoted JSON field", () => {
        const out = redactSecretAssignments('{"user": "ana", "password": "hunter2", "note": "ok"}');
        expect(out).not.toContain("hunter2");
        expect(out).toContain('"user": "ana"');
        expect(out).toContain('"note": "ok"');
    });

    it("ends a quoted value at its closing quote, not at an escaped quote", () => {
        const assignment = redactSecretAssignments('export API_KEY="abc\\" def" && run');
        expect(assignment).toBe("export API_KEY=[REDACTED: Secret Assignment] && run");
        const field = redactSecretAssignments('{"password":"ab\\"cd","user":"ana"}');
        expect(field).toBe('{"password":"[REDACTED: Secret Field]","user":"ana"}');
    });

    it("replaces the value of a SECRET_KEY assignment and field", () => {
        expect(redactSecretAssignments("SECRET_KEY=abcd1234 run")).toBe("SECRET_KEY=[REDACTED: Secret Assignment] run");
        expect(redactSecretFields({ SECRET_KEY: "abcd1234" })).toEqual({ SECRET_KEY: "[REDACTED: Secret Field]" });
    });

    it("replaces the rest of the text after a quote that does not close", () => {
        expect(redactSecretAssignments('export API_KEY="abc')).toBe("export API_KEY=[REDACTED: Secret Assignment]");
        expect(redactSecretAssignments("export API_KEY='abc\ndef")).toBe("export API_KEY=[REDACTED: Secret Assignment]");
        expect(redactSecretAssignments('API_KEY="abc\\')).toBe("API_KEY=[REDACTED: Secret Assignment]");
        expect(redactSecretAssignments('{"user": "ana", "password": "hunter2')).toBe('{"user": "ana", "password": "[REDACTED: Secret Field]"');
    });

    it("replaces a double-quoted assignment value that holds spaces", () => {
        const out = redactSecretAssignments('API_KEY="abc 123" run');
        expect(out).not.toContain("abc 123");
        expect(out).toContain("run");
    });

    it("keeps a sequence, a token count, and a comparison unchanged", () => {
        const text = `{"sequence":"${"ACGT".repeat(10)}","max_tokens":100} if token == other max_tokens=5`;
        expect(redactSecretAssignments(text)).toBe(text);
    });
});

describe("redactSecretForms", () => {
    it("replaces a private-key block from its begin line to its end line", () => {
        const out = redactSecretForms("before\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\nBBBB\n-----END OPENSSH PRIVATE KEY-----\nafter");
        expect(out).toBe("before\n[REDACTED: Private Key]\nafter");
    });

    it("hides the rest of the text after a begin line with no end line", () => {
        expect(redactSecretForms("a -----BEGIN RSA PRIVATE KEY-----\nAAAA\nBBBB")).toBe("a [REDACTED: Private Key]");
    });

    it("hides the text before an end line with no begin line", () => {
        expect(redactSecretForms("AAAA\nBBBB\n-----END RSA PRIVATE KEY-----\nafter")).toBe("[REDACTED: Private Key]\nafter");
    });

    it("hides each block of a text that holds more than one", () => {
        const block = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----";
        expect(redactSecretForms(`one ${block} two ${block} three`)).toBe("one [REDACTED: Private Key] two [REDACTED: Private Key] three");
    });

    it("keeps a public key block", () => {
        const text = "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----";
        expect(redactSecretForms(text)).toBe(text);
    });

    it("replaces the password of a URL and keeps the user and the host", () => {
        expect(redactSecretForms("get https://ana:hunter3@example.com/x now")).toBe("get https://ana:[REDACTED: URL Password]@example.com/x now");
        const plain = "see https://example.com:8080/a@b and mailto:ana@example.com";
        expect(redactSecretForms(plain)).toBe(plain);
    });

    it("replaces the password of a -u or --user option and keeps the user", () => {
        expect(redactSecretForms("curl -u ana:hunter4 https://x")).toBe("curl -u ana:[REDACTED: Password] https://x");
        expect(redactSecretForms("curl --user ana:hunter4 https://x")).toBe("curl --user ana:[REDACTED: Password] https://x");
        expect(redactSecretForms("curl --user=ana:hunter4 https://x")).toBe("curl --user=ana:[REDACTED: Password] https://x");
        expect(redactSecretForms('curl -u "ana:hunter 4" https://x')).toBe('curl -u "ana:[REDACTED: Password]" https://x');
        expect(redactSecretForms("curl -u ana https://x")).toBe("curl -u ana https://x");
    });

    it("replaces the value of a --name value flag and of a --name=value flag", () => {
        expect(redactSecretForms("mysql --password hunter2 --host db")).toBe("mysql --password [REDACTED: Secret Flag] --host db");
        expect(redactSecretForms("run --api-key=abc123 --verbose")).toBe("run --api-key=[REDACTED: Secret Flag] --verbose");
        expect(redactSecretForms('run --token "a b c" next')).toBe("run --token [REDACTED: Secret Flag] next");
        expect(redactSecretForms("run --token 'abc")).toBe("run --token [REDACTED: Secret Flag]");
    });

    it("keeps a flag with no secret name, and a secret flag with no value", () => {
        const text = "run --max-tokens 100 --name ana --password --verbose";
        expect(redactSecretForms(text)).toBe(text);
    });

    it("replaces the value of a header or YAML pair whose name ends with a secret word", () => {
        expect(redactSecretForms('curl -H "X-Api-Key: k123" -H "Accept: json"')).toBe('curl -H "X-Api-Key: [REDACTED: Secret Pair]" -H "Accept: json"');
        expect(redactSecretForms("db:\n  db_password: p789\n  user: ana")).toBe("db:\n  db_password: [REDACTED: Secret Pair]\n  user: ana");
        expect(redactSecretForms("Authorization: Basic abc")).toBe("Authorization: [REDACTED: Secret Pair]");
    });

    it("finds a secret pair after a pair with a name that holds no secret on the same line", () => {
        expect(redactSecretForms("user: ana password: hunter2")).toBe("user: ana password: [REDACTED: Secret Pair]");
        expect(redactSecretForms("max_tokens: 5 bypass: yes")).toBe("max_tokens: 5 bypass: [REDACTED: Secret Pair]");
        expect(redactSecretForms("a: b: c token: t0k\nname: x")).toBe("a: b: c token: [REDACTED: Secret Pair]\nname: x");
    });

    it("scans a long line of pairs with no secret name in linear time", () => {
        const line = "k: v ".repeat(40_000);
        const started = performance.now();
        expect(redactSecretForms(line)).toBe(line);
        expect(performance.now() - started).toBeLessThan(2_000);
    });

    it("replaces the value of a Cookie and a Set-Cookie header to the end of the line", () => {
        const request = redactSecretForms("GET /\nCookie: session=c456; theme=dark\nHost: x");
        expect(request).not.toContain("c456");
        expect(request).not.toContain("theme=dark");
        expect(request.split("[REDACTED: ")).toHaveLength(2);
        expect(request).toContain("\nHost: x");
        const set = redactSecretForms("Set-Cookie: sid=c456; HttpOnly");
        expect(set).not.toContain("c456");
        expect(set.split("[REDACTED: ")).toHaveLength(2);
    });

    it("replaces the whole value of a secret pair, a marker from an earlier rule included", () => {
        const text = redactSecretForms("password: [REDACTED: Password] hunter2");
        expect(text).not.toContain("hunter2");
        expect(text.startsWith("password: [REDACTED: ")).toBe(true);
    });

    it("replaces a quoted cookie header, a cookie assignment, and a cookie field", () => {
        const header = redactSecretForms('curl -H "Cookie: session=hunter6" -H "Accept: json"');
        expect(header).not.toContain("hunter6");
        expect(header).toContain('-H "Accept: json"');
        expect(redactSecretForms("cookie=hunter7 run")).toBe("cookie=[REDACTED: Secret Assignment] run");
        expect(redactSecretForms('{"Set-Cookie": "id=hunter8"}')).toBe('{"Set-Cookie": "[REDACTED: Secret Field]"}');
        expect(redactSecretFields({ Cookie: "a", "Set-Cookie": "b", cookies: "kept" })).toEqual({
            Cookie: "[REDACTED: Secret Field]",
            "Set-Cookie": "[REDACTED: Secret Field]",
            cookies: "kept",
        });
    });

    it("replaces a number and a bare word in a quoted password field", () => {
        expect(redactSecretForms('{"password": 123456, "user": "ana"}')).toBe('{"password": [REDACTED: Secret Field], "user": "ana"}');
        expect(redactSecretForms('{"api_key":abc123}')).toBe('{"api_key":[REDACTED: Secret Field]}');
        expect(redactSecretForms('{"password": "hunter2", "n": 1}')).toBe('{"password": "[REDACTED: Secret Field]", "n": 1}');
    });

    it("counts pass as a secret word and keeps PWD and max_tokens", () => {
        expect(redactSecretForms("DB_PASS=hunter2 run")).toBe("DB_PASS=[REDACTED: Secret Assignment] run");
        expect(redactSecretFields({ pass: "hunter2" })).toEqual({ pass: "[REDACTED: Secret Field]" });
        const text = 'PWD=/x max_tokens=100 {"max_tokens": 5} pwd: /x';
        expect(redactSecretForms(text)).toBe(text);
    });

    it("keeps the marker of an earlier rule and still removes a value that only starts like a marker", () => {
        expect(redactSecretForms("a --token=abc b")).toBe("a --token=[REDACTED: Secret Flag] b");
        expect(redactSecretForms("API_KEY=[REDACTED:hunter2 run")).not.toContain("hunter2");
    });

    it("keeps a sequence unchanged", () => {
        const text = `sequence: ${"ACGT".repeat(10)}`;
        expect(redactSecretForms(text)).toBe(text);
    });

    it("does a long text of each form in a bounded time", () => {
        const size = 24_576;
        const texts = [
            "--".concat("a".repeat(size)),
            "http://".concat("u".repeat(size)),
            '-u "'.concat("a".repeat(size)),
            "Cookie".repeat(size / 6),
            "-----BEGIN ".repeat(size / 11),
            "a: ".repeat(size / 3),
            '--password "'.repeat(size / 12),
        ];
        const start = performance.now();
        for (const text of texts) redactSecretForms(text);
        expect(performance.now() - start).toBeLessThan(500);
    });

    it("leaves redactSecrets free of each value-only rule", () => {
        const text =
            '--password hunter2 DB_PASS=x {"password": 123} Cookie: a=b -u ana:pw -----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY----- https://ana:pw@example.com';
        expect(redactSecrets(text)).toBe(text);
    });
});
