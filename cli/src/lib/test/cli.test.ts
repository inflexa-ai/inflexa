import { describe, expect, spyOn, test } from "bun:test";
import * as clack from "@clack/prompts";

import { replaceProperty } from "../../test_support/replace_property.ts";
import { promptSecret, stdinIsTTY, stdoutIsTTY } from "../cli.ts";

describe("stdinIsTTY", () => {
    // The same object as `process.stdin`, typed as a pipe sees it: the property can be absent.
    const stdin: { isTTY?: boolean } = process.stdin;

    test("is true when stdin is a terminal", () => {
        replaceProperty(stdin, "isTTY", true);
        expect(stdinIsTTY()).toBe(true);
    });

    test("is false when stdin is not a terminal", () => {
        replaceProperty(stdin, "isTTY", false);
        expect(stdinIsTTY()).toBe(false);
    });

    test("is false when stdin has no isTTY property, as a pipe has none", () => {
        replaceProperty(stdin, "isTTY", undefined);
        expect(stdinIsTTY()).toBe(false);
    });

    test("reads the property at each call", () => {
        replaceProperty(stdin, "isTTY", true);
        expect(stdinIsTTY()).toBe(true);
        replaceProperty(stdin, "isTTY", false);
        expect(stdinIsTTY()).toBe(false);
    });
});

test("stdoutIsTTY is true only for a terminal, also when stdout has no isTTY property, as a pipe has none", () => {
    const stdout: { isTTY?: boolean } = process.stdout;
    const answers = [true, false, undefined].map((value) => {
        replaceProperty(stdout, "isTTY", value);
        return stdoutIsTTY();
    });
    expect(answers).toEqual([true, false, false]);
});

test("promptSecret removes invisible control characters before prompting", async () => {
    replaceProperty(process.stdin, "isTTY", true);
    let shown = "";
    const spy = spyOn(clack, "password").mockImplementation((opts) => {
        shown = opts.message;
        return Promise.resolve("secret");
    });
    try {
        expect(await promptSecret("API_KEY\u001b[2K (token\u001b[31m)")).toBe("secret");
        expect(shown).toBe("API_KEY[2K (token[31m)");
    } finally {
        spy.mockRestore();
    }
});
