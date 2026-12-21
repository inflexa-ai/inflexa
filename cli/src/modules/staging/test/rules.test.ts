import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";

import type { Result } from "neverthrow";

import { realTempDir } from "../../../test_support/temp_dir.ts";
import type { SourceRule } from "../../../types/source.ts";
import { checkSourcePath, readProtectedFolders, stringRuleOf, type CheckedSource, type ProtectedFolders } from "../rules.ts";

// Each test gets its own machine in a temporary folder: a home folder, a data root, and a config folder, thus no
// rule reads the folders of the person who runs the tests.
let top = "";
let home = "";
let dataRoot = "";
let config = "";
let folders: ProtectedFolders;

beforeEach(async () => {
    top = realTempDir("inflexa-source-rules-");
    home = join(top, "home", "ana");
    dataRoot = join(top, "data", "inflexa");
    config = join(top, "config", "inflexa");
    for (const dir of [home, dataRoot, config, join(top, "data", "trial", "counts")]) mkdirSync(dir, { recursive: true });
    folders = await readProtectedFolders({ home, cli: [dataRoot, config] });
});

afterEach(() => {
    rmSync(top, { recursive: true, force: true });
});

function person(given: string): Promise<Result<CheckedSource, SourceRule>> {
    return checkSourcePath({ given, agentBase: null }, folders);
}

describe("the source rules", () => {
    test("The home folder is refused", async () => {
        expect((await person(home))._unsafeUnwrapErr()).toBe("root_or_home");
    });

    test("the root folder and a folder that holds the home folder are refused", async () => {
        expect((await person(parse(top).root))._unsafeUnwrapErr()).toBe("root_or_home");
        expect((await person(join(top, "home")))._unsafeUnwrapErr()).toBe("root_or_home");
    });

    test("The data root is refused: a folder that holds it, the root itself, and a folder under it", async () => {
        mkdirSync(join(dataRoot, "sources", "s1"), { recursive: true });
        for (const given of [join(top, "data"), dataRoot, join(dataRoot, "sources", "s1"), config]) {
            expect((await person(given))._unsafeUnwrapErr()).toBe("protected_folder");
        }
    });

    test("The output of an analysis is refused by its dot segment, and so is a file source with a dot", async () => {
        const output = join(top, "data", "trial", ".inflexa", "analyses", "qc", "runs");
        mkdirSync(output, { recursive: true });
        writeFileSync(join(top, "data", "trial", ".env"), "KEY=x");
        expect((await person(output))._unsafeUnwrapErr()).toBe("dot_segment");
        expect((await person(join(top, "data", "trial", ".env")))._unsafeUnwrapErr()).toBe("dot_segment");
    });

    test("A second path to the home folder is refused: a link resolves to the home folder", async () => {
        symlinkSync(home, join(top, "home-view"));
        expect((await person(join(top, "home-view")))._unsafeUnwrapErr()).toBe("root_or_home");
    });

    test("A path that does not resolve is refused", async () => {
        expect((await person(join(top, "data", "trial", "gone")))._unsafeUnwrapErr()).toBe("unresolved");
    });

    test("a folder that a person names is let in with its real path and its kind", async () => {
        expect((await person(join(top, "data", "trial", "counts")))._unsafeUnwrap()).toEqual({
            realPath: join(top, "data", "trial", "counts"),
            isFolder: true,
        });
    });

    test("A relative path of the agent joins the folder of the analysis, in each form", async () => {
        const base = join(top, "data", "trial");
        for (const given of ["counts", "./counts", "x/../counts"]) {
            expect((await checkSourcePath({ given, agentBase: base }, folders))._unsafeUnwrap()).toEqual({ realPath: join(base, "counts"), isFolder: true });
        }
    });

    test("An agent path on win32 is relative only: an absolute path, a share, and a drive are refused on the string", async () => {
        for (const given of ["\\\\host\\share\\data", "D:\\data", "C:data", "\\data", "/data"]) {
            expect((await checkSourcePath({ given, agentBase: "C:\\trial" }, folders))._unsafeUnwrapErr()).toBe("not_real_path");
        }
    });

    test("one location gets one answer: a dot segment that normalization removes is no dot segment", async () => {
        const base = join(top, "data", "trial");
        expect((await person(join(base, ".h", "..", "counts")))._unsafeUnwrap().realPath).toBe(join(base, "counts"));
        expect((await checkSourcePath({ given: ".h/../counts", agentBase: base }, folders))._unsafeUnwrap().realPath).toBe(join(base, "counts"));
    });

    test("A link cannot carry an attach of the agent", async () => {
        const base = join(top, "data", "trial");
        mkdirSync(join(top, "data", "other"));
        symlinkSync(join(top, "data", "other"), join(base, "ref"));
        expect((await checkSourcePath({ given: "ref", agentBase: base }, folders))._unsafeUnwrapErr()).toBe("not_real_path");
        // A person who names a path through a link gets the real path.
        expect((await person(join(base, "ref")))._unsafeUnwrap().realPath).toBe(join(top, "data", "other"));
    });

    test("A path that the records cannot name is refused: a control character, a bidi mark, a backslash, or more than 1024 bytes", async () => {
        // NTFS refuses a control character and a backslash in a name, thus on win32 no folder on the disk has one.
        const names = process.platform === "win32" ? ["rtl\u202emark"] : ["new\nline", "rtl\u202emark", "back\\slash"];
        for (const name of names) {
            mkdirSync(join(top, "data", name));
            expect((await person(join(top, "data", name)))._unsafeUnwrapErr()).toBe("path_rule");
        }
        expect((await person(join(top, "data", "x".repeat(1100))))._unsafeUnwrapErr()).toBe("path_rule");
    });

    test("a relative path of a person is refused, because only the agent has a folder to join it to", async () => {
        expect((await person("data/trial"))._unsafeUnwrapErr()).toBe("unresolved");
    });
});

describe("the rules that read no disk", () => {
    test("A migrated input that the rules refuse shows as refused: the home folder and a dot segment", () => {
        expect(stringRuleOf(home, folders)).toBe("root_or_home");
        expect(stringRuleOf(join(top, "data", "trial", ".inflexa", "analyses", "qc"), folders)).toBe("dot_segment");
        expect(stringRuleOf(join(top, "data", "trial", "counts"), folders)).toBeNull();
    });

    test("The data root and the config folder show the rule of the folders of Inflexa, and a control character the path rule", () => {
        expect(stringRuleOf(dataRoot, folders)).toBe("protected_folder");
        expect(stringRuleOf(config, folders)).toBe("protected_folder");
        expect(stringRuleOf(join(top, "data", "a\u0007b"), folders)).toBe("path_rule");
    });

    test("A win32 path splits its segments with its own separator, on each platform", () => {
        expect(stringRuleOf("C:\\data\\trial\\counts.csv", folders)).toBeNull();
        expect(stringRuleOf("\\\\lab\\share\\trial", folders)).toBeNull();
        expect(stringRuleOf("C:\\data\\.git\\x", folders)).toBe("dot_segment");
        expect(stringRuleOf("C:\\data\\a\u0007b", folders)).toBe("path_rule");
    });

    test("A drive root and a share root are roots", () => {
        expect(stringRuleOf("D:\\", folders)).toBe("root_or_home");
        expect(stringRuleOf("\\\\srv\\share", folders)).toBe("root_or_home");
        expect(stringRuleOf("\\\\srv\\share\\trial", folders)).toBeNull();
    });

    test("A backslash inside a POSIX segment breaks the path rule", () => {
        expect(stringRuleOf("/data/a\\b.csv", folders)).toBe("path_rule");
    });
});
