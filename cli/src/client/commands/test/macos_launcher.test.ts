import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

const MACOS = join(import.meta.dir, "..", "..", "..", "..", "launcher", "macos");
const CONTENTS = join(MACOS, "Inflexa Pro.app", "Contents");

/** The fields of the Icon Composer `icon.json` that decide the glass of a layer. The parse drops each other field. */
const ICON_EFFECTS = z.object({
    groups: z.array(
        z.object({
            layers: z.array(z.object({ "image-name": z.string(), glass: z.boolean() })),
            specular: z.boolean(),
            shadow: z.object({ kind: z.string() }),
            translucency: z.object({ enabled: z.boolean() }),
        }),
    ),
});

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

    test("scenario: the app bundle names the asset catalog — CFBundleIconName is AppIcon", () => {
        const plist = readFileSync(join(CONTENTS, "Info.plist"), "utf8");

        expect(plistElementAfter(plist, "CFBundleIconName")).toBe("<string>AppIcon</string>");
    });

    test("scenario: the source and the catalog have no glass — the mark layer has no glass, its group no specular, shadow, or translucency, and no appearance changes them", () => {
        const raw = readFileSync(join(MACOS, "AppIcon.icon", "icon.json"), "utf8");
        const icon = JSON.parseResult(raw, ICON_EFFECTS)._unsafeUnwrap();

        // Icon Composer writes a setting for one appearance (dark, tinted) as a `<field>-specializations` key, which the parse drops.
        expect(raw).not.toContain("-specializations");

        expect(icon).toEqual({
            groups: [
                {
                    layers: [{ "image-name": "mark.svg", glass: false }],
                    specular: false,
                    shadow: { kind: "none" },
                    translucency: { enabled: false },
                },
            ],
        });
    });

    test("scenario: the release builds a universal app — Info.plist has LSMinimumSystemVersion 13.0", () => {
        const plist = readFileSync(join(CONTENTS, "Info.plist"), "utf8");

        expect(plistElementAfter(plist, "LSMinimumSystemVersion")).toBe("<string>13.0</string>");
    });
});
