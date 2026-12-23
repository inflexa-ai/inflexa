import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { migrations, runMigrations } from "../../db/primary_migrations.ts";
import { folderNameOfProject, projectNameFromFolder, uniqueProjectName } from "../project_name.ts";

describe("projectNameFromFolder", () => {
    test("a plain folder name stays as it is, and a name outside ASCII keeps each character", () => {
        expect(projectNameFromFolder("trial")).toBe("trial");
        expect(projectNameFromFolder("données 2024")).toBe("données 2024");
    });

    test("a folder name with control characters: the escape sequence loses its ESC", () => {
        expect(projectNameFromFolder("a\u001b[31mb")).toBe("a[31mb");
    });

    test("DEL, a C1 control, and the line and paragraph separators are removed", () => {
        expect(projectNameFromFolder("a\u007fb\u009bc d e\tf\ng")).toBe("abcdefg");
    });

    test("each bidi format character is removed", () => {
        const bidi = ["\u061c", "\u200e", "\u200f", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069"];
        expect(projectNameFromFolder(`x${bidi.join("")}y`)).toBe("xy");
    });

    test("the cut counts code points, thus a name of 300 emoji keeps 248", () => {
        const name = projectNameFromFolder("\u{1F9EC}".repeat(300));
        expect(Array.from(name)).toHaveLength(248);
    });

    test("a name of exactly 248 code points stays whole, and one more is cut", () => {
        expect(projectNameFromFolder("a".repeat(248))).toBe("a".repeat(248));
        expect(projectNameFromFolder("a".repeat(249))).toBe("a".repeat(248));
    });

    test("a removed character does not count against the cut", () => {
        expect(projectNameFromFolder(`${"\u001b".repeat(10)}${"a".repeat(248)}`)).toBe("a".repeat(248));
    });

    test("the cut comes before the trim, thus a cut never leaves a trailing space", () => {
        expect(projectNameFromFolder(`${"a".repeat(247)} bcd`)).toBe("a".repeat(247));
        expect(projectNameFromFolder("  trial  ")).toBe("trial");
    });

    test("a name with nothing left gives Project", () => {
        expect(projectNameFromFolder("")).toBe("Project");
        expect(projectNameFromFolder("   ")).toBe("Project");
        expect(projectNameFromFolder("\u001b\u202e ")).toBe("Project");
    });
});

describe("uniqueProjectName", () => {
    function dbWithProjects(names: readonly string[]): Database {
        const db = new Database(":memory:");
        runMigrations(db, migrations)._unsafeUnwrap();
        const insert = db.prepare("INSERT INTO projects (id, created_at, updated_at, name, description, tags, anchor_id) VALUES (?, 1, 1, ?, NULL, '', NULL)");
        for (const [i, name] of names.entries()) insert.run(`p${i}`, name);
        return db;
    }

    test("a free name stays as it is", () => {
        expect(uniqueProjectName(dbWithProjects(["other"]), "trial")).toBe("trial");
    });

    test("a taken name gets the suffix (2), then the smallest free suffix", () => {
        expect(uniqueProjectName(dbWithProjects(["trial"]), "trial")).toBe("trial (2)");
        expect(uniqueProjectName(dbWithProjects(["trial", "trial (2)"]), "trial")).toBe("trial (3)");
        expect(uniqueProjectName(dbWithProjects(["trial", "trial (3)"]), "trial")).toBe("trial (2)");
    });

    test("a taken suffix with a free base gives the base", () => {
        expect(uniqueProjectName(dbWithProjects(["trial (2)"]), "trial")).toBe("trial");
    });

    test("a name that only looks like a suffix does not count", () => {
        const db = dbWithProjects(["trial", "trial (x)", "trial (2) old", "trial(2)", "trial (2)x"]);
        expect(uniqueProjectName(db, "trial")).toBe("trial (2)");
    });

    test("a pattern character in the name matches only itself", () => {
        expect(uniqueProjectName(dbWithProjects(["axb", "abc"]), "a*b")).toBe("a*b");
        expect(uniqueProjectName(dbWithProjects(["a*b", "axb (2)"]), "a*b")).toBe("a*b (2)");
        expect(uniqueProjectName(dbWithProjects(["abc", "a_c"]), "a%")).toBe("a%");
    });

    test("the read searches the unique index of the name and scans no table", () => {
        const db = dbWithProjects(["trial"]);
        const plan = db
            .query<{ detail: string }, { $base: string }>(
                "EXPLAIN QUERY PLAN SELECT name FROM projects WHERE name = $base OR (name >= $base || ' (' AND name < $base || ' )')",
            )
            .all({ $base: "trial" })
            .map((row) => row.detail);
        expect(plan.some((detail) => detail.includes("sqlite_autoindex_projects_2"))).toBe(true);
        expect(plan.some((detail) => detail.startsWith("SCAN projects"))).toBe(false);
    });
});

describe("folderNameOfProject", () => {
    test.each([
        ["Melanoma cohort", "Melanoma cohort"],
        ["données 2024 · 東京", "données 2024 · 東京"],
        ['IL6/IL8: a "pilot"', "IL6-IL8- a -pilot-"],
        ["a\\b*c?d<e>f|g", "a-b-c-d-e-f-g"],
        ["../../etc", "-..-etc"],
        ["..", "Project"],
        [" . ", "Project"],
        [".hidden", "hidden"],
        ["v1. ", "v1"],
        ["a\u001b\u202eb", "ab"],
        ["CON", "Project CON"],
        ["con.txt", "Project con.txt"],
        ["Lpt9.tar.gz", "Project Lpt9.tar.gz"],
        ["CON .txt", "Project CON .txt"],
        ["", "Project"],
        [".CON.", "Project CON"],
        ["COM\u00b9", "Project COM\u00b9"],
        ["CONIN$", "Project CONIN$"],
        ["conout$.log", "Project conout$.log"],
        ["Clock$", "Project Clock$"],
        ["a\ufeffb", "ab"],
        ["COM10", "COM10"],
        ["Conrad", "Conrad"],
    ])("scenario: A name that is no folder name: %j gives %j", (name, folder) => {
        expect(folderNameOfProject(name)).toBe(folder);
    });

    test("a name of 200 bytes stays, one more byte goes, and no character is cut", () => {
        expect(folderNameOfProject("a".repeat(200))).toBe("a".repeat(200));
        expect(folderNameOfProject("a".repeat(201))).toBe("a".repeat(200));
        expect(folderNameOfProject("a".repeat(198) + "😀")).toBe("a".repeat(198));
        expect(folderNameOfProject("a".repeat(199) + "\u00e9")).toBe("a".repeat(199));
        expect(folderNameOfProject("CON." + "a".repeat(196))).toBe("Project CON." + "a".repeat(188));
        expect(folderNameOfProject("a".repeat(199) + " b")).toBe("a".repeat(199));
    });
});
