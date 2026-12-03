import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CONTENTS = join(import.meta.dir, "..", "..", "..", "..", "launcher", "macos", "Inflexa Pro.app", "Contents");

function plistElementAfter(plist: string, keyName: string): string {
    const key = `<key>${keyName}</key>`;
    expect(plist).toContain(key);
    const afterKey = plist.slice(plist.indexOf(key) + key.length).trimStart();
    return afterKey.slice(0, afterKey.indexOf("</string>") + "</string>".length);
}

describe("macos-launcher: the app bundle", () => {
    test("scenario: the app bundle names an icon that exists — CFBundleIconFile is AppIcon, and Contents/Resources/AppIcon.icns is an icns file", () => {
        const plist = readFileSync(join(CONTENTS, "Info.plist"), "utf8");

        expect(plistElementAfter(plist, "CFBundleIconFile")).toBe("<string>AppIcon</string>");
        expect(
            readFileSync(join(CONTENTS, "Resources", "AppIcon.icns"))
                .subarray(0, 4)
                .toString("latin1"),
        ).toBe("icns");
    });

    test("scenario: the release builds a universal app — Info.plist has LSMinimumSystemVersion 13.0", () => {
        const plist = readFileSync(join(CONTENTS, "Info.plist"), "utf8");

        expect(plistElementAfter(plist, "LSMinimumSystemVersion")).toBe("<string>13.0</string>");
    });
});
