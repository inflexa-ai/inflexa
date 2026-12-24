import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NPM_DIR = join(import.meta.dir, "..", "..", "..", ".github", "npm");
const ASSETS = ["inflexa-darwin-arm64", "inflexa-darwin-x64", "inflexa-linux-x64", "inflexa-linux-arm64", "inflexa-windows-x64.exe"];
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];

let root: string;

/** The binary of a release asset: a script that names its asset. */
const binaryOf = (asset: string): string => `#!/bin/sh\necho "binary of ${asset}"\n`;

beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "inflexa-npm-"));
    const assets = join(root, "assets");
    mkdirSync(assets);
    for (const name of ASSETS) writeFileSync(join(assets, name), binaryOf(name));
    const digest = (name: string): string => createHash("sha256").update(binaryOf(name)).digest("hex");
    writeFileSync(join(assets, "SHA256SUMS"), ASSETS.map((name) => `${digest(name)}  ${name}\n`).join(""));
    writeFileSync(join(assets, "THIRD-PARTY-NOTICES.txt"), "");
    // The release server, and the computer of the person: `fetch` reads the asset folder, and the platform is a variable.
    writeFileSync(
        join(root, "computer.cjs"),
        `const [platform, arch] = process.env.FAKE_PLATFORM.split("-");
         Object.defineProperty(process, "platform", { value: platform });
         Object.defineProperty(process, "arch", { value: arch });
         globalThis.fetch = async (url) => {
             const base = "https://github.com/inflexa-ai/inflexa/releases/download/v1.2.3/";
             if (!url.startsWith(base)) throw new Error("not the release: " + url);
             const name = url.slice(base.length);
             if (process.env.FAKE_RELEASE === "404") return new Response("", { status: 404 });
             const body = require("node:fs").readFileSync(${JSON.stringify(assets)} + "/" + name);
             return new Response(process.env.FAKE_RELEASE === "corrupt" && name !== "SHA256SUMS" ? "other" : body);
         };`,
    );
    const assembled = Bun.spawnSync([process.execPath, join(NPM_DIR, "assemble.ts"), "--version", "1.2.3", "--assets", assets, "--out", join(root, "dist")]);
    if (assembled.exitCode !== 0) throw new Error(assembled.stderr.toString());
});

afterAll(() => {
    rmSync(root, { recursive: true, force: true });
});

/** Run the postinstall of the wrapper in a new global folder of npm, with the platform package as `delivered` says. */
function install(platform: string, opts: { delivered?: "whole" | "no binary"; release?: "404" | "corrupt" } = {}) {
    const modules = join(mkdtempSync(join(root, "global-")), "node_modules", "@inflexa-ai");
    const wrapper = join(modules, "inflexa");
    cpSync(join(root, "dist", "inflexa"), wrapper, { recursive: true });
    const packageDir = join(modules, `inflexa-${platform}`);
    if (opts.delivered !== undefined) cpSync(join(root, "dist", `inflexa-${platform}`), packageDir, { recursive: true });
    if (opts.delivered === "no binary") rmSync(join(packageDir, "bin"), { recursive: true });
    const node = (script: string) =>
        Bun.spawnSync(["node", "--require", join(root, "computer.cjs"), join(wrapper, script)], {
            env: { ...process.env, FAKE_PLATFORM: platform, FAKE_RELEASE: opts.release ?? "" },
        });
    const ran = node("postinstall.js");
    const fallback = join(wrapper, "bin-fallback", platform.startsWith("win32") ? "inflexa.exe" : "inflexa");
    return {
        exitCode: ran.exitCode,
        stderr: ran.stderr.toString(),
        fallback: existsSync(fallback) ? readFileSync(fallback, "utf8") : null,
        start: () => node(join("bin", "inflexa.js")).stdout.toString(),
    };
}

describe("the postinstall of the npm package", () => {
    test("gets the binary from the release on each platform when npm delivered no platform package", () => {
        const got = PLATFORMS.map((platform) => {
            const { exitCode, fallback } = install(platform);
            return [platform, exitCode, fallback];
        });
        expect(got).toEqual(PLATFORMS.map((platform) => [platform, 0, binaryOf(`inflexa-${platform.replace("win32-x64", "windows-x64.exe")}`)]));
    });

    test("downloads nothing when the platform package is there", () => {
        expect(install("linux-arm64", { delivered: "whole", release: "404" })).toMatchObject({ exitCode: 0, stderr: "", fallback: null });
    });

    test("gives an inflexa that starts, also when the platform package has no binary", () => {
        const installs = [install("linux-arm64", { delivered: "whole" }), install("linux-arm64"), install("linux-arm64", { delivered: "no binary" })];
        expect(installs.map(({ start }) => start())).toEqual(installs.map(() => "binary of inflexa-linux-arm64\n"));
    });

    test("fails with the reason when there is no binary", () => {
        const cases = [install("linux-arm64", { release: "404" }), install("linux-arm64", { release: "corrupt" }), install("freebsd-x64")];
        expect(cases.map(({ exitCode, fallback }) => [exitCode, fallback])).toEqual([
            [1, null],
            [1, null],
            [1, null],
        ]);
        expect(cases[0]?.stderr).toContain("download failed (HTTP 404)");
        expect(cases[1]?.stderr).toContain("checksum mismatch for inflexa-linux-arm64");
        expect(cases[2]?.stderr).toContain("no prebuilt binary exists for freebsd-x64");
    });
});
