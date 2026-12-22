import { describe, expect, test } from "bun:test";

import {
    canonicalPath,
    isOnThisMachine,
    isRootPath,
    pathBaseName,
    pathBound,
    pathFormOf,
    pathRoot,
    pathSegments,
    pathSeparator,
    pinnedFolder,
} from "../paths.ts";

describe("pinnedFolder", () => {
    const root = "/data/trial/.inflexa/analyses/qc";

    test("an item below a step folder pins to the step folder, which no sandbox can replace", () => {
        expect(pinnedFolder(`${root}/runs/r1/s1/work/out/x.command`, false)).toBe(`${root}/runs/r1/s1`);
        expect(pinnedFolder(`${root}/runs/r1/s1/work`, true)).toBe(`${root}/runs/r1/s1`);
    });

    test("the step folder pins to itself", () => {
        expect(pinnedFolder(`${root}/runs/r1/s1`, true)).toBe(`${root}/runs/r1/s1`);
    });

    test("an item above the step level, or under a session tail, pins to the workspace root", () => {
        expect(pinnedFolder(`${root}/runs/r1`, true)).toBe(root);
        expect(pinnedFolder(`${root}/conversation-sessions/t1/table.csv`, false)).toBe(root);
        expect(pinnedFolder(`${root}/x.url`, false)).toBe(root);
        expect(pinnedFolder(root, true)).toBe(root);
    });

    test("outside a workspace, a folder pins itself and a file the folder that holds it", () => {
        expect(pinnedFolder("/Users/me/Downloads/Tool.app", true)).toBe("/Users/me/Downloads/Tool.app");
        expect(pinnedFolder("/data/trial/counts.csv", false)).toBe("/data/trial");
    });

    test("the outermost workspace root wins over the same names that an agent makes below it", () => {
        expect(pinnedFolder(`${root}/runs/r1/s1/work/.inflexa/analyses/z/runs/a/b/x`, false)).toBe(`${root}/runs/r1/s1`);
    });

    test("a win32 path pins in its own form, on each platform", () => {
        const win = "C:\\data\\trial\\.inflexa\\analyses\\qc";
        expect(pinnedFolder(`${win}\\runs\\r1\\s1\\work\\x.csv`, false)).toBe(`${win}\\runs\\r1\\s1`);
        expect(pinnedFolder(`${win}\\x.url`, false)).toBe(win);
        expect(pinnedFolder("C:\\data\\trial\\counts.csv", false)).toBe("C:\\data\\trial");
        expect(pinnedFolder("\\\\lab\\share\\counts.csv", false)).toBe("\\\\lab\\share");
        expect(pinnedFolder("C:\\counts.csv", false)).toBe("C:\\");
    });

    test("a folder whose name only resembles the layout is no workspace", () => {
        expect(pinnedFolder("/data/inflexa/analyses/qc/x.csv", false)).toBe("/data/inflexa/analyses/qc");
    });
});

describe("pathFormOf", () => {
    test("the text gives the form: POSIX with a leading slash, win32 with a drive or a UNC share", () => {
        expect(pathFormOf("/data/trial")).toBe("posix");
        expect(pathFormOf("//a")).toBe("posix");
        expect(pathFormOf("C:\\data")).toBe("win32");
        expect(pathFormOf("c:/data")).toBe("win32");
        expect(pathFormOf("\\\\srv\\share\\x")).toBe("win32");
    });

    test("a relative path, a root-relative path, a drive-relative path, a device path, and a server with no share have no form", () => {
        for (const path of ["", ".", "data/x", "\\x", "C:x", "C:", "\\\\srv", "\\\\srv\\", "\\\\?\\C:\\x", "\\\\.\\C:\\x", "\\\\\\x"])
            expect(pathFormOf(path)).toBeNull();
    });
});

describe("canonicalPath", () => {
    test("a POSIX path loses its trailing slash, its doubled slashes, and its dot segments", () => {
        expect(canonicalPath("/data/counts/")).toBe("/data/counts");
        expect(canonicalPath("//a")).toBe("/a");
        expect(canonicalPath("/a/./b/../c")).toBe("/a/c");
        expect(canonicalPath("/")).toBe("/");
        expect(canonicalPath("/a/..")).toBe("/");
    });

    test("a win32 path takes the separator `\\`, the upper-case drive letter, and no trailing separator", () => {
        expect(canonicalPath("c:/data/counts/")).toBe("C:\\data\\counts");
        expect(canonicalPath("C:\\a\\..\\x")).toBe("C:\\x");
        expect(canonicalPath("C:\\")).toBe("C:\\");
        expect(canonicalPath("\\\\srv\\share\\a\\")).toBe("\\\\srv\\share\\a");
        expect(canonicalPath("//srv/share/a")).toBe("/srv/share/a");
    });

    test("a share root has no trailing separator", () => {
        expect(canonicalPath("\\\\srv\\share")).toBe("\\\\srv\\share");
        expect(canonicalPath("\\\\srv\\share\\a\\..")).toBe("\\\\srv\\share");
    });

    test("a path in neither form gives null, also a UNC server with no share", () => {
        for (const path of ["", ".", "data", "\\\\srv", "\\\\srv\\", "\\\\?\\C:\\x", "C:x"]) expect(canonicalPath(path)).toBeNull();
    });

    test("an anchored path resolves against the base in the form of the base", () => {
        expect(canonicalPath("data/x.csv", "/data/trial")).toBe("/data/trial/data/x.csv");
        expect(canonicalPath(".", "/data/trial")).toBe("/data/trial");
        expect(canonicalPath("../up/x.csv", "/data/trial")).toBe("/data/up/x.csv");
        expect(canonicalPath("data\\x.csv", "C:\\trial")).toBe("C:\\trial\\data\\x.csv");
        expect(canonicalPath("data/x.csv", "C:\\trial")).toBe("C:\\trial\\data\\x.csv");
        expect(canonicalPath(".", "\\\\srv\\share\\w")).toBe("\\\\srv\\share\\w");
    });

    test("a base in neither form gives null, and a drive-relative path of a win32 base gives null", () => {
        expect(canonicalPath("x", "relative")).toBeNull();
        expect(canonicalPath("D:x", "C:\\trial")).toBeNull();
    });

    test("the canonical text is a fixed point", () => {
        for (const path of ["/", "/a/b", "C:\\", "C:\\a\\b", "\\\\srv\\share", "\\\\srv\\share\\a"]) expect(canonicalPath(path)).toBe(path);
    });
});

describe("the root and the segments of a path", () => {
    test("each form has its root, and only a root is a root", () => {
        expect(pathRoot("/a/b")).toBe("/");
        expect(pathRoot("C:\\a\\b")).toBe("C:\\");
        expect(pathRoot("\\\\srv\\share\\a")).toBe("\\\\srv\\share");
        expect(pathRoot("a/b")).toBeNull();
        expect(pathRoot("\\\\srv")).toBeNull();
        for (const root of ["/", "C:\\", "\\\\srv\\share"]) expect(isRootPath(root)).toBe(true);
        for (const path of ["/a", "C:\\a", "\\\\srv\\share\\a", "a", "\\\\srv"]) expect(isRootPath(path)).toBe(false);
    });

    test("the segments are the parts below the root, with the separator of the form", () => {
        expect(pathSegments("/b/y/counts.csv")).toEqual(["b", "y", "counts.csv"]);
        expect(pathSegments("/a\\b")).toEqual(["a\\b"]);
        expect(pathSegments("C:\\Users\\u\\x.csv")).toEqual(["Users", "u", "x.csv"]);
        expect(pathSegments("\\\\srv\\share\\d\\x")).toEqual(["d", "x"]);
        expect(pathSegments("/")).toEqual([]);
        expect(pathSegments("C:\\")).toEqual([]);
        expect(pathSegments("\\\\srv\\share")).toEqual([]);
        expect(pathSegments("relative/x")).toEqual([]);
    });

    test("the base name is the last segment, a root has none, and a path in neither form gives its POSIX base name", () => {
        expect(pathBaseName("/data/trial")).toBe("trial");
        expect(pathBaseName("C:\\trial")).toBe("trial");
        expect(pathBaseName("/")).toBe("");
        expect(pathBaseName("C:\\")).toBe("");
        expect(pathBaseName("\\\\srv\\share")).toBe("");
        expect(pathBaseName("relative/x")).toBe("x");
    });

    test("the separator and the bound of a form", () => {
        expect(pathSeparator("posix")).toBe("/");
        expect(pathSeparator("win32")).toBe("\\");
        expect(pathBound("posix")).toBe("0");
        expect(pathBound("win32")).toBe("]");
        // The bound is the character after the separator in the binary order.
        expect("/".charCodeAt(0) + 1).toBe("0".charCodeAt(0));
        expect("\\".charCodeAt(0) + 1).toBe("]".charCodeAt(0));
    });
});

describe("isOnThisMachine", () => {
    test.each(["C:\\Users\\a\\report.html", "c:/a.html"])("on win32, %s is on a drive", (path) => {
        expect(isOnThisMachine(path, "win32")).toBe(true);
    });

    test.each([
        "\\\\srv\\share\\report.html",
        "//srv/share/report.html",
        "/\\srv\\share\\report.html",
        "\\\\?\\C:\\a.html",
        "//?/C:/a.html",
        "\\\\.\\pipe\\x",
        "\\\\?\\UNC\\srv\\share\\a.html",
        "\\a.html",
        "report.html",
    ])("on win32, %s is a share, a device, or a path with no drive", (path) => {
        expect(isOnThisMachine(path, "win32")).toBe(false);
    });

    test("on POSIX, each absolute path is on this machine", () => {
        expect(["/home/a/report.html", "//home/a/report.html", "report.html"].map((path) => isOnThisMachine(path, "linux"))).toEqual([true, true, false]);
    });
});
