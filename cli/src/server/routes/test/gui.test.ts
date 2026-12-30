import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";
import { z } from "zod";

import type { LicenseGate, LicenseGateOpts } from "../../../modules/license/gate.ts";
import { signIn as signInBrowser } from "../../../test_support/browser_session.ts";
import {
    bundleNexus,
    fakeSignIn,
    fixtureArchive,
    json,
    removeLicenseFiles,
    seedInstalledBundle,
    settleActivation,
    testGateOpts,
    type FakeHttp,
    type FakeSignIn,
} from "../../../test_support/license.ts";
import { jsonBody } from "../../../test_support/response_body.ts";
import { idleAppDeps } from "../../../test_support/server.ts";
import { buildApp, DEFAULT_APP_OPTS } from "../../app.ts";
import { FAVICON_PNG, guiRoutes } from "../gui.ts";
import type { ServerEnv } from "../../http.ts";

const TOKEN = "a".repeat(64);
const AUTH = { Authorization: `Bearer ${TOKEN}` };

const THEME_SCRIPT = `document.documentElement.dataset.theme = localStorage.getItem("theme") ?? "dark";`;
const INDEX_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Inflexa Pro</title>
<script>${THEME_SCRIPT}</script>
<script type="module" crossorigin src="/gui/assets/index-a1b2.js"></script>
<link rel="stylesheet" href="/gui/assets/index-a1b2.css">
</head>
<body><div id="root"></div></body>
</html>
`;
const BUNDLE = {
    "index.html": INDEX_HTML,
    "assets/index-a1b2.js": `console.log("Inflexa Pro");`,
    "assets/index-a1b2.css": "body { margin: 0; }",
    "favicon.svg": `<svg xmlns="http://www.w3.org/2000/svg"/>`,
};

let archive: Awaited<ReturnType<typeof fixtureArchive>>;
let base: string;
let outside: string;

beforeAll(async () => {
    archive = await fixtureArchive(BUNDLE);
});

beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-gui-")));
    outside = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-gui-outside-")));
    writeFileSync(join(outside, "secret.txt"), "secret");
});

afterEach(() => {
    removeLicenseFiles();
    rmSync(base, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
});

function appWith(license: Partial<LicenseGateOpts> & { http: FakeHttp }): ReturnType<typeof buildApp> {
    return buildApp(idleAppDeps(TOKEN), {
        ...DEFAULT_APP_OPTS,
        license: { ...testGateOpts({ http: license.http, guiDir: join(base, "gui") }), ...license },
    });
}

const stateSchema = z.looseObject({ state: z.string() });

async function stateOf(app: ReturnType<typeof buildApp>): Promise<string> {
    return stateSchema.parse(await jsonBody(app.request("/api/v1/license", { headers: AUTH }))).state;
}

/** An app whose gate is `ready` with the fixture bundle on disk, through a license key and the fake Nexus. */
async function readyApp(): Promise<ReturnType<typeof buildApp>> {
    await seedInstalledBundle(join(base, "gui"), "v1.2.3", BUNDLE);
    const app = appWith({ http: bundleNexus(archive) });
    const kept = await app.request("/api/v1/license/key", {
        method: "POST",
        headers: { ...AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({ key: "lk" }),
    });
    expect(kept.status).toBe(202);
    await settleActivation();
    expect(await stateOf(app)).toBe("ready");
    return app;
}

const bundleRoot = (): string => join(base, "gui", "v1.2.3");

function cspSource(text: string): string {
    return `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
}

/** The text of each inline `script` and `style` element of a page, read with the HTML parser of the runtime. */
async function inlineBlocks(html: string): Promise<{ scripts: string[]; styles: string[] }> {
    const scripts: string[] = [];
    const styles: string[] = [];
    let current: { list: string[]; text: string } | null = null;
    const collect = (list: string[]): HTMLRewriterTypes.HTMLRewriterElementContentHandlers => ({
        element(element) {
            if (element.hasAttribute("src")) return;
            const block = { list, text: "" };
            current = block;
            element.onEndTag(() => {
                block.list.push(block.text);
                current = null;
            });
        },
        text(chunk) {
            if (current !== null) current.text += chunk.text;
        },
    });
    await new HTMLRewriter().on("script", collect(scripts)).on("style", collect(styles)).transform(new Response(html)).text();
    return { scripts, styles };
}

/**
 * A check of the listed forms that make the browser load a file, not of each form: an element with `src`, `srcset`, or
 * `poster`, an element other than `<a>` with `href` or `xlink:href` (`<link>`, and `<image>` and `<use>` of SVG), an
 * `<object>` with `data`, and `url(`, `image-set(`, `@import`, or `@font-face` in a style, in any case. An element
 * reports as its tag and the attributes that load. The exact Content-Security-Policy blocks at runtime each load that it
 * governs. No directive of the CSP governs a meta refresh, a navigation that needs no user action, thus the check also
 * reports `<meta http-equiv="refresh">` (in any case).
 */
async function externalLoads(html: string): Promise<string[]> {
    const found: string[] = [];
    await new HTMLRewriter()
        .on(`[src], [href]:not(a), [xlink\\:href]:not(a), [srcset], [poster], object[data], meta[http-equiv="refresh" i]`, {
            element(element) {
                const loads = element.tagName === "a" ? ["src", "srcset", "poster"] : ["src", "href", "xlink:href", "srcset", "poster"];
                const attributes = loads.filter((name) => element.hasAttribute(name));
                if (element.tagName === "object" && element.hasAttribute("data")) attributes.push("data");
                if (element.tagName === "meta" && element.getAttribute("http-equiv")?.toLowerCase() === "refresh") attributes.push("http-equiv=refresh");
                found.push(`<${element.tagName} ${attributes.join(" ")}>`);
            },
        })
        .transform(new Response(html))
        .text();
    const { styles } = await inlineBlocks(html);
    for (const style of styles.map((text) => text.toLowerCase())) {
        for (const token of ["url(", "image-set(", "@import", "@font-face"]) if (style.includes(token)) found.push(token);
    }
    return found;
}

/** The text with each run of whitespace as one space, and no space next to the punctuation of CSS. */
function squeeze(text: string): string {
    let out = "";
    for (const char of text) {
        const space = char.trim() === "";
        if (space && (out === "" || out.endsWith(" ") || "(:{;,".includes(out.at(-1) ?? ""))) continue;
        if (!space && "(){}:;,".includes(char) && out.endsWith(" ")) out = out.slice(0, -1);
        out += space ? " " : char;
    }
    return out.trim();
}

/** The body of each CSS block at the top level of `css` whose prelude is `prelude`, compared after `squeeze`. */
function topLevelBlocks(css: string, prelude: string): string[] {
    const bodies: string[] = [];
    let start = 0;
    for (let i = 0; i < css.length; i++) {
        if (css[i] === ";" || css[i] === "}") start = i + 1;
        if (css[i] !== "{") continue;
        let depth = 0;
        let end = i;
        for (; end < css.length; end++) {
            if (css[end] === "{") depth++;
            if (css[end] === "}" && --depth === 0) break;
        }
        if (squeeze(css.slice(start, i)) === squeeze(prelude)) bodies.push(css.slice(i + 1, end));
        i = end;
        start = end + 1;
    }
    return bodies;
}

/** The declarations of a CSS block with no nested block, by property name, with the squeezed value of each. */
function declarations(body: string): Map<string, string> {
    const found = new Map<string, string>();
    for (const declaration of body.split(";")) {
        const colon = declaration.indexOf(":");
        if (colon !== -1) found.set(declaration.slice(0, colon).trim(), squeeze(declaration.slice(colon + 1)));
    }
    return found;
}

const APP_ICON = join(import.meta.dir, "..", "..", "..", "..", "launcher", "macos", "Inflexa Pro.app", "Contents", "Resources", "AppIcon.icns");

/**
 * The entries of an icns file by type. The file is the magic `icns` and a 4-byte big-endian length of the whole file,
 * then entries of a 4-byte type and a 4-byte big-endian length that counts the 8 bytes of that header too.
 */
function icnsEntries(file: Buffer): Map<string, Buffer> {
    expect(file.subarray(0, 4).toString("latin1")).toBe("icns");
    expect(file.readUInt32BE(4)).toBe(file.length);
    const entries = new Map<string, Buffer>();
    let offset = 8;
    while (offset < file.length) {
        const length = file.readUInt32BE(offset + 4);
        expect(length).toBeGreaterThanOrEqual(8);
        expect(offset + length).toBeLessThanOrEqual(file.length);
        entries.set(file.subarray(offset, offset + 4).toString("latin1"), file.subarray(offset + 8, offset + length));
        offset += length;
    }
    return entries;
}

/** A node of the fake DOM that the script of the activation page runs against. It holds only what the script uses. */
class FakeElement {
    readonly children: (FakeElement | string)[] = [];
    readonly attributes = new Map<string, string>();
    readonly listeners = new Map<string, ((event: { preventDefault(): void }) => unknown)[]>();
    readonly style: Record<string, string> = {};
    className = "";
    value = "";
    href = "";
    target = "";
    rel = "";
    placeholder = "";
    autocomplete = "";
    spellcheck = true;
    constructor(readonly tag: string) {}
    get classList(): { add(name: string): void } {
        return { add: (name) => void (this.className = this.className === "" ? name : `${this.className} ${name}`) };
    }
    get textContent(): string {
        return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
    }
    set textContent(text: string) {
        this.children.splice(0, this.children.length, text);
    }
    appendChild(child: FakeElement): FakeElement {
        this.children.push(child);
        return child;
    }
    append(text: string): void {
        this.children.push(text);
    }
    replaceChildren(): void {
        this.children.splice(0, this.children.length);
    }
    setAttribute(name: string, value: string): void {
        this.attributes.set(name, value);
    }
    addEventListener(type: string, listener: (event: { preventDefault(): void }) => unknown): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    async fire(type: string): Promise<void> {
        for (const listener of this.listeners.get(type) ?? []) await listener({ preventDefault: () => undefined });
    }
    find(match: (node: FakeElement) => boolean): FakeElement[] {
        const found: FakeElement[] = [];
        for (const child of this.children) {
            if (typeof child === "string") continue;
            if (match(child)) found.push(child);
            found.push(...child.find(match));
        }
        return found;
    }
}

const SIGNING_IN = {
    state: "signing_in",
    userCode: "WXYZ-1234",
    verificationUri: "https://auth.test/activate?user_code=WXYZ-1234",
    expiresAt: "2026-12-01T10:10:00.000Z",
};

type RunningPage = {
    readonly log: string[];
    readonly tab: { opener: unknown; location: { href: string }; closed: boolean };
    text(): string;
    labels(): string[];
    field(): FakeElement | undefined;
    link(): FakeElement | undefined;
    bar(): FakeElement | undefined;
    type(text: string): void;
    submit(): Promise<void>;
    click(label: string): Promise<void>;
};

/**
 * Run the real script of the activation page against the fake DOM. `answers` maps the last segment of each license route
 * to its JSON answer, and `status` answers each request with that HTTP status. The poll timer never fires.
 */
async function runPage(answers: Record<string, unknown> & { status?: number }): Promise<RunningPage> {
    const html = await (await appWith({ http: bundleNexus(archive) }).request("/gui/")).text();
    const script = (await inlineBlocks(html)).scripts[0] ?? "";
    const view = new FakeElement("div");
    const log: string[] = [];
    const tab: RunningPage["tab"] & { close(): void } = { opener: {}, location: { href: "" }, closed: false, close: () => void (tab.closed = true) };
    const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    const fetchFake = (path: string, init: { method: string }): Promise<Response> => {
        log.push(`${init.method} ${path}`);
        if (answers.status !== undefined) return Promise.resolve(new Response("{}", { status: answers.status }));
        const answer = answers[path.split("/").at(-1) ?? ""];
        return Promise.resolve(Response.json(answer ?? { state: "failed", message: `no answer for ${path}` }));
    };
    const windowFake = {
        open: () => {
            log.push("open");
            return tab;
        },
    };
    const documentFake = { getElementById: () => view, createElement: (tag: string) => new FakeElement(tag) };
    // The page script reads these names as globals, and the parameters of the function shadow them with the fakes.
    // oxlint-disable-next-line typescript/no-implied-eval, typescript/no-unsafe-call -- the test runs the exact inline script that the server sends, and `Function` gives it no type
    new Function("document", "fetch", "window", "location", "setInterval", script)(documentFake, fetchFake, windowFake, { reload: () => undefined }, () => 0);
    await settle();
    const field = (): FakeElement | undefined => view.find((node) => node.tag === "input")[0];
    return {
        log,
        tab,
        text: () => view.textContent,
        labels: () => view.find((node) => node.tag === "button" || node.className === "or").map((node) => node.textContent),
        field,
        link: () => view.find((node) => node.tag === "a")[0],
        bar: () => view.find((node) => node.attributes.get("role") === "progressbar")[0],
        type(text) {
            const input = field();
            if (input === undefined) throw new Error("the page has no key field");
            input.value = text;
            void input.fire("input");
        },
        async submit() {
            await view.find((node) => node.tag === "form")[0]?.fire("submit");
            await settle();
        },
        async click(label) {
            const button = view.find((node) => node.tag === "button" && node.textContent === label)[0];
            if (button === undefined) throw new Error(`the page has no button ${label}`);
            await button.fire("click");
            await settle();
        },
    };
}

describe("the activation page", () => {
    test("a server with no credential: /gui/analyses/a1 answers 200 with the activation page and `Cache-Control: no-store`", async () => {
        const app = appWith({ http: bundleNexus(archive) });
        const response = await app.request("/gui/analyses/a1");
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toStartWith("text/html");
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
        const page = await response.text();
        expect(page).toContain("<title>Inflexa Pro</title>");
        expect(page).toContain("/api/v1/license");
        expect(page).not.toContain(TOKEN);
    });

    test("the CSP permits only the inline script and style of the page, images of its own origin, and connections to its own origin", async () => {
        const response = await appWith({ http: bundleNexus(archive) }).request("/gui/");
        const { scripts, styles } = await inlineBlocks(await response.text());
        expect(scripts).toHaveLength(1);
        expect(styles).toHaveLength(1);
        const csp = response.headers.get("Content-Security-Policy") ?? "";
        expect(csp.split("; ")).toEqual([
            "default-src 'none'",
            `script-src ${cspSource(scripts[0] ?? "")}`,
            `style-src ${cspSource(styles[0] ?? "")}`,
            "img-src 'self'",
            "connect-src 'self'",
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'none'",
        ]);
    });

    test("the user text says Inflexa Pro, and names no terminal command", async () => {
        const page = await (await appWith({ http: bundleNexus(archive) }).request("/gui/")).text();
        expect(page).not.toContain("inflexa ");
        expect(page).not.toContain("terminal");
        expect(page).toContain("This browser is not signed in to the Inflexa server. Start Inflexa Pro again.");
        expect(page).toContain("no license seat. Ask the admin of your team for a seat, or enter a key.");
    });

    test("a request to an idle gate starts the first activation", async () => {
        const signIn: FakeSignIn = fakeSignIn();
        const app = appWith({ http: bundleNexus(archive), signIn });
        await app.request("/gui/analyses/a1");
        await settleActivation();
        expect(signIn.tokenCalls()).toBe(1);
        expect(await stateOf(app)).toBe("signed_out");
    });

    test("an unauthenticated request in the state signed_out, unlicensed, or failed starts no activation", async () => {
        const cases: { state: string; signIn: FakeSignIn; license: () => Response }[] = [
            { state: "signed_out", signIn: fakeSignIn(), license: () => json({ licensed: true }) },
            { state: "unlicensed", signIn: fakeSignIn(() => ({ kind: "token", token: "at" })), license: () => json({ licensed: false }) },
            { state: "failed", signIn: fakeSignIn(() => ({ kind: "token", token: "at" })), license: () => json({ code: 503 }, 503) },
        ];
        for (const { state, signIn, license } of cases) {
            const http = bundleNexus(archive, license);
            const app = appWith({ http, signIn });
            await app.request("/gui/");
            await settleActivation();
            expect(await stateOf(app)).toBe(state);
            const before = { tokens: signIn.tokenCalls(), requests: http.requests.length };
            for (const path of ["/gui/", "/gui/x", "/gui/assets/a.js"]) await app.request(path);
            await settleActivation();
            expect({ state, tokens: signIn.tokenCalls(), requests: http.requests.length }).toEqual({ state, ...before });
        }
    });

    test("the page asks for a check at its load with a credential, then reads the state", async () => {
        const page = await (await appWith({ http: bundleNexus(archive) }).request("/gui/")).text();
        expect(page).toContain(`call("POST", "/api/v1/license/check")`);
        expect(page).toContain(`call("GET", "/api/v1/license")`);
    });

    test("scenario: two choices: Sign in, the OR line, and the key form", async () => {
        const page = await runPage({ check: { state: "signed_out", notice: null } });
        expect(page.labels()).toEqual(["Sign in", "or", "Use the key"]);
        expect(page.text()).toContain("Sign in with an account that has a license seat, or enter a license key.");
    });

    test("scenario: a refused key: the error goes below the field, and the field keeps the typed key", async () => {
        const page = await runPage({
            check: { state: "signed_out", notice: null },
            key: { state: "signed_out", notice: "This key is not valid. Check it, then try again.", keyRefused: true },
        });
        page.type("INFX-7Q2M-4KD8-K9PD");
        await page.submit();
        expect(page.field()?.value).toBe("INFX-7Q2M-4KD8-K9PD");
        expect(page.field()?.className).toBe("invalid");
        expect(page.text().endsWith("This key is not valid. Check it, then try again.")).toBe(true);
    });

    test("scenario: the person signs in: the tab opens before the request, then gets the sign-in page", async () => {
        const page = await runPage({ check: { state: "signed_out", notice: null }, "sign-in": SIGNING_IN });
        await page.click("Sign in");
        expect(page.log).toEqual(["POST /api/v1/license/check", "open", "POST /api/v1/license/sign-in"]);
        expect(page.tab.location.href).toBe(SIGNING_IN.verificationUri);
        expect(page.tab.opener).toBeNull();
        expect(page.text()).toContain("Waiting for the sign-in");
        expect(page.link()?.href).toBe(SIGNING_IN.verificationUri);
        expect(page.link()?.target).toBe("_blank");
        expect(page.link()?.rel).toBe("noopener noreferrer");
        expect(page.labels()).toEqual(["or", "Use the key"]);
    });

    test("scenario: a user with no seat: the page names the email, and the button switches the account", async () => {
        const page = await runPage({ check: { state: "unlicensed", email: "dana@lab.org" }, "switch-account": SIGNING_IN });
        expect(page.text()).toContain("dana@lab.org has no license seat. Ask the admin of your team for a seat, or enter a key.");
        await page.click("Sign in with another account");
        expect(page.log).toEqual(["POST /api/v1/license/check", "open", "POST /api/v1/license/switch-account"]);
        expect(page.tab.location.href).toBe(SIGNING_IN.verificationUri);
    });

    test("scenario: a license key with no seat: the text names the key, and Sign in switches the account", async () => {
        const byKey = await runPage({ check: { state: "unlicensed", byKey: true }, "switch-account": SIGNING_IN });
        expect(byKey.text()).toContain("This license key has no license seat.");
        await byKey.click("Sign in");
        expect(byKey.log).toEqual(["POST /api/v1/license/check", "open", "POST /api/v1/license/switch-account"]);
        const noEmail = await runPage({ check: { state: "unlicensed" } });
        expect(noEmail.text()).toContain("This account has no license seat.");
    });

    test("scenario: a download of the bundle: License active, the bytes, and the bar", async () => {
        const known = await runPage({
            check: { state: "checking", license: { account: "dana@lab.org" }, download: { bytes: 42_000_000, totalBytes: 120_000_000 } },
        });
        expect(known.text()).toContain("License active · dana@lab.org");
        expect(known.text()).toContain("Downloading Inflexa Pro42 MB of 120 MB");
        expect(known.bar()?.attributes.get("aria-valuenow")).toBe("42000000");
        const unknown = await runPage({ check: { state: "checking", license: { account: null }, download: { bytes: 42_000_000, totalBytes: null } } });
        expect(unknown.text()).toContain("License active");
        expect(unknown.text()).toContain("Downloading Inflexa Pro42 MB");
        expect(unknown.bar()?.className).toBe("bar unknown");
    });

    test("after the licensed answer and before the download, the page does not say that it checks the license", async () => {
        const page = await runPage({ check: { state: "checking", license: { account: "dana@lab.org" } } });
        expect(page.text()).toContain("Inflexa gets Inflexa Pro.");
        expect(page.text()).not.toContain("checks your license");
    });

    test("scenario: a stopped download: the bytes, the restart text, and Try again that starts an activation", async () => {
        const page = await runPage({
            check: {
                state: "failed",
                message: "The download of Inflexa Pro v1.2.3 failed: TypeError: socket closed",
                license: { account: "dana@lab.org" },
                download: { bytes: 42_000_000, totalBytes: 120_000_000 },
            },
        });
        expect(page.text()).toContain("The download stopped at 42 MB of 120 MB.");
        expect(page.text()).toContain("The connection ended before the download was complete. Inflexa starts the download again.");
        expect(page.text()).not.toContain("TypeError");
        await page.click("Try again");
        expect(page.log).toEqual(["POST /api/v1/license/check", "POST /api/v1/license/check"]);
    });

    test("scenario: a browser that is not signed in: the page names no terminal command", async () => {
        const page = await runPage({ status: 401 });
        expect(page.text()).toBe("Inflexa ProThis browser is not signed in to the Inflexa server. Start Inflexa Pro again.");
    });

    test("the path with no trailing slash: /gui answers 301 to /gui/", async () => {
        const response = await appWith({ http: bundleNexus(archive) }).request("/gui");
        expect(response.status).toBe(301);
        expect(response.headers.get("Location")).toBe("/gui/");
    });

    test("the page holds no credential: a request with the session cookie gets the same page, with no token", async () => {
        const app = appWith({ http: bundleNexus(archive) });
        const cookie = await signInBrowser(app, TOKEN);
        const plain = await (await app.request("/gui/")).text();
        const withCookie = await (await app.request("/gui/", { headers: { Cookie: cookie } })).text();
        expect(withCookie).toBe(plain);
        expect(withCookie).not.toContain(TOKEN);
        expect(withCookie).not.toContain(cookie.split("=")[1] ?? cookie);
    });

    test("the page loads nothing outside itself but its icon: one `<link href>`, and no `url(`, `image-set(`, `@import`, or `@font-face` in its style", async () => {
        const page = await (await appWith({ http: bundleNexus(archive) }).request("/gui/")).text();
        expect(await externalLoads(page)).toEqual(["<link href>"]);
    });

    test("the page links `/favicon.ico` as its icon, and its CSP has `img-src 'self'` (scenario: The activation page shows the icon)", async () => {
        const response = await appWith({ http: bundleNexus(archive) }).request("/gui/");
        const links: { rel: string | null; href: string | null }[] = [];
        await new HTMLRewriter()
            .on("link", {
                element(element) {
                    links.push({ rel: element.getAttribute("rel"), href: element.getAttribute("href") });
                },
            })
            .transform(new Response(await response.text()))
            .text();
        expect(links).toEqual([{ rel: "icon", href: "/favicon.ico" }]);
        expect((response.headers.get("Content-Security-Policy") ?? "").split("; ")).toContain("img-src 'self'");
    });

    test("the check of the loads reports each file that a page loads: a font, a style sheet, an import, an image, SVG, media, and an object, and a meta refresh, a navigation that the CSP does not govern", async () => {
        const fontPage = `<!doctype html><html><head><style>@font-face { font-family: Inter; src: url(/gui/inter.woff2); }</style><link rel="stylesheet" href="/gui/a.css"></head><body></body></html>`;
        expect(await externalLoads(fontPage)).toEqual(["<link href>", "url(", "@font-face"]);
        expect(await externalLoads(`<style>@import "a.css";</style>`)).toEqual(["@import"]);
        expect(await externalLoads(`<style>@IMPORT "a.css"; main { background: URL(/a.png); }</style>`)).toEqual(["url(", "@import"]);
        expect(await externalLoads(`<style>main { background: image-set("a.png" 1x); }</style>`)).toEqual(["image-set("]);
        expect(await externalLoads(`<main><img src="/gui/mark.png"></main>`)).toEqual(["<img src>"]);
        expect(await externalLoads(`<picture><source srcset="/gui/a.avif"></picture>`)).toEqual(["<source srcset>"]);
        expect(await externalLoads(`<video poster="/gui/a.png"></video>`)).toEqual(["<video poster>"]);
        expect(await externalLoads(`<object data="/gui/a.svg"></object>`)).toEqual(["<object data>"]);
        expect(await externalLoads(`<svg><image href="/gui/a.png"/><use href="/gui/s.svg#m"/></svg>`)).toEqual(["<image href>", "<use href>"]);
        expect(await externalLoads(`<head><meta http-equiv="Refresh" content="0; url=https://example.com/"></head>`)).toEqual(["<meta http-equiv=refresh>"]);
        expect(await externalLoads(`<svg><image xlink:href="/gui/a.png"/><use XLink:Href="/gui/s.svg#m"/></svg>`)).toEqual([
            "<image xlink:href>",
            "<use xlink:href>",
        ]);
        expect(
            await externalLoads(
                `<head><meta http-equiv="content-type" content="text/html"></head><main><a href="/gui/">Home</a><svg><a xlink:href="/gui/">Home</a></svg><div data-x="1"></div></main>`,
            ),
        ).toEqual([]);
    });

    test("the dark theme: the dark `:root` sets each token of the light `:root` again, except `--radius` and a `var(...)` token, which follow the theme; `:root` keeps `color-scheme: light dark`", async () => {
        const { styles } = await inlineBlocks(await (await appWith({ http: bundleNexus(archive) }).request("/gui/")).text());
        const style = styles[0] ?? "";
        const lightRoots = topLevelBlocks(style, ":root");
        expect(lightRoots).toHaveLength(1);
        const light = declarations(lightRoots[0] ?? "");
        expect(light.get("color-scheme")).toBe("light dark");
        const darkRoots = topLevelBlocks(style, "@media (prefers-color-scheme: dark)").flatMap((media) => topLevelBlocks(media, ":root"));
        expect(darkRoots).toHaveLength(1);
        const dark = declarations(darkRoots[0] ?? "");
        const themed = [...light].filter(([name, value]) => name.startsWith("--") && name !== "--radius" && !value.startsWith("var(")).map(([name]) => name);
        expect(themed).toContain("--background");
        expect(themed.filter((name) => !dark.has(name))).toEqual([]);
        expect([...dark.keys()].filter((name) => !light.has(name))).toEqual([]);
    });

    test("the wordmark: an inline SVG named Inflexa, with an `inf` group of 3 paths in `fill: var(--primary)` and a `currentColor` group of 4 paths, comes before #view in <main>, outside #view, and the page names Inflexa Pro", async () => {
        const page = await (await appWith({ http: bundleNexus(archive) }).request("/gui/")).text();
        const order: string[] = [];
        const viewBoxes: (string | null)[] = [];
        let infPaths = 0;
        let lexaPaths = 0;
        await new HTMLRewriter()
            .on(`main > svg[role="img"][aria-label="Inflexa"]`, {
                element: (svg) => {
                    order.push("wordmark");
                    viewBoxes.push(svg.getAttribute("viewBox"));
                },
            })
            .on(`main > svg[role="img"][aria-label="Inflexa"] > g.inf path`, { element: () => void infPaths++ })
            .on(`main > svg[role="img"][aria-label="Inflexa"] > g[fill="currentColor"] path`, { element: () => void lexaPaths++ })
            .on("main > #view", { element: () => void order.push("#view") })
            .on("#view svg", { element: () => void order.push("svg in #view") })
            .transform(new Response(page))
            .text();
        expect(order).toEqual(["wordmark", "#view"]);
        expect(viewBoxes).toEqual(["100 60 1300 390"]);
        expect({ infPaths, lexaPaths }).toEqual({ infPaths: 3, lexaPaths: 4 });
        const { styles } = await inlineBlocks(page);
        expect(declarations(topLevelBlocks(styles[0] ?? "", ".wordmark .inf")[0] ?? "").get("fill")).toBe("var(--primary)");
        expect(page).toContain("<h1>Inflexa Pro</h1>");
    });
});

describe("the icon at /favicon.ico", () => {
    const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

    test("a request with no credential gets 200, `Content-Type: image/png`, and a body that starts with the PNG signature (scenario: A browser asks for the icon)", async () => {
        const response = await appWith({ http: bundleNexus(archive) }).request("/favicon.ico");
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe("image/png");
        expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
        const bytes = new Uint8Array(await response.arrayBuffer());
        expect([...bytes.subarray(0, 8)]).toEqual(PNG_SIGNATURE);
        // The IHDR chunk follows the signature: its width and height are the big-endian words at bytes 16 and 20.
        const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        expect(new TextDecoder().decode(bytes.subarray(12, 16))).toBe("IHDR");
        expect([header.getUint32(16), header.getUint32(20)]).toEqual([64, 64]);
    });

    test("a server with a licensed bundle serves the same icon, with no credential", async () => {
        const app = await readyApp();
        const idle = await appWith({ http: bundleNexus(archive) }).request("/favicon.ico");
        const ready = await app.request("/favicon.ico");
        expect(ready.status).toBe(200);
        expect(ready.headers.get("Content-Type")).toBe("image/png");
        expect(Buffer.from(await ready.arrayBuffer()).equals(Buffer.from(await idle.arrayBuffer()))).toBe(true);
    });

    test("the icon is the `ic12` entry of AppIcon.icns of the macOS app, byte for byte", () => {
        const entries = icnsEntries(readFileSync(APP_ICON));
        const ic12 = entries.get("ic12");
        expect(ic12).toBeDefined();
        expect(FAVICON_PNG.equals(ic12 ?? Buffer.alloc(0))).toBe(true);
    });
});

describe("the hashed assets of the previous bundle", () => {
    /** The gui routes over a gate that serves `v0.4.1` after an update in this process from `v0.4.0`. */
    async function updatedApp(): Promise<Hono<ServerEnv>> {
        const previousRoot = join(base, "gui", "v0.4.0");
        const root = join(base, "gui", "v0.4.1");
        await new Bun.Archive({ ...BUNDLE, "assets/route-old1.js": "old route", "manifest-old.json": "old manifest" }).extract(previousRoot);
        await new Bun.Archive({ ...BUNDLE, "index.html": "<!doctype html><title>new</title>", "assets/route-new2.js": "new route" }).extract(root);
        symlinkSync(join(outside, "secret.txt"), join(previousRoot, "assets", "leak-0000.js"));
        const gate: Pick<LicenseGate, "state" | "activate"> = {
            state: () => ({ state: "ready", version: "v0.4.1", root, previousRoot }),
            activate: () => Promise.resolve(),
        };
        return new Hono<ServerEnv>().route("/gui/", guiRoutes(gate));
    }

    test("an open tab of the previous bundle gets its hashed asset with the immutable cache rule and the CSP of its bundle", async () => {
        const app = await updatedApp();
        const response = await app.request("/gui/assets/route-old1.js");
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("old route");
        expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
        expect(response.headers.get("Content-Security-Policy")).toBe(
            `default-src 'self'; script-src 'self' 'wasm-unsafe-eval' ${cspSource(THEME_SCRIPT)}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        );
    });

    test("a bundle swap while reading index.html for its CSP keeps each bundle policy on its own root", async () => {
        const v1Script = "window.__v=1";
        const v2Script = "window.__v=2";
        const v1Root = join(base, "gui", "v1.0.0");
        const v2Root = join(base, "gui", "v2.0.0");
        await new Bun.Archive({ "index.html": `<!doctype html><script>${v1Script}</script>` }).extract(v1Root);
        await new Bun.Archive({ "index.html": `<!doctype html><script>${v2Script}</script>` }).extract(v2Root);
        let activeRoot = v1Root;
        const gate: Pick<LicenseGate, "state" | "activate"> = {
            state: () => ({ state: "ready", version: activeRoot === v1Root ? "v1.0.0" : "v2.0.0", root: activeRoot }),
            activate: () => Promise.resolve(),
        };
        const app = new Hono<ServerEnv>().route("/gui/", guiRoutes(gate));
        const firstEntered = Promise.withResolvers<undefined>();
        const releaseFirst = Promise.withResolvers<undefined>();
        let seen = 0;
        const textSpy = spyOn(Response.prototype, "text").mockImplementation(async function (this: Response) {
            seen += 1;
            if (seen === 1) {
                firstEntered.resolve(undefined);
                await releaseFirst.promise;
            }
            return new TextDecoder().decode(await this.arrayBuffer());
        });
        try {
            const firstReq = app.request("/gui/");
            await firstEntered.promise;
            activeRoot = v2Root;
            const secondRes = await app.request("/gui/");
            releaseFirst.resolve(undefined);
            const firstRes = await firstReq;
            const laterRes = await app.request("/gui/");
            expect(firstRes.headers.get("Content-Security-Policy")).toContain(cspSource(v1Script));
            expect(secondRes.headers.get("Content-Security-Policy")).toContain(cspSource(v2Script));
            expect(laterRes.headers.get("Content-Security-Policy")).toContain(cspSource(v2Script));
            expect(laterRes.headers.get("Content-Security-Policy")).not.toContain(cspSource(v1Script));
        } finally {
            textSpy.mockRestore();
        }
    });

    test("a script outside assets/ also gets the site CSP", async () => {
        const app = await readyApp();
        await Bun.write(join(bundleRoot(), "standalone-worker.js"), "self.postMessage('ok');");
        const page = await app.request("/gui/");
        const worker = await app.request("/gui/standalone-worker.js");
        expect(worker.status).toBe(200);
        expect(worker.headers.get("Content-Security-Policy")).toBe(page.headers.get("Content-Security-Policy"));
    });

    test("the served bundle wins, and its page is the page of the new bundle", async () => {
        const app = await updatedApp();
        expect(await (await app.request("/gui/assets/route-new2.js")).text()).toBe("new route");
        expect(await (await app.request("/gui/")).text()).toBe("<!doctype html><title>new</title>");
    });

    test("a file of the previous bundle outside assets/ gives the page of the new bundle", async () => {
        const app = await updatedApp();
        const response = await app.request("/gui/manifest-old.json");
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("<!doctype html><title>new</title>");
    });

    test("an asset of no bundle, and a link of the previous bundle that leaves it, answer 404", async () => {
        const app = await updatedApp();
        for (const path of ["/gui/assets/none-0000.js", "/gui/assets/leak-0000.js"]) {
            expect({ path, status: (await app.request(path)).status }).toEqual({ path, status: 404 });
        }
    });
});

describe("the bundle of Inflexa Pro at /gui/", () => {
    test("a failed read of `index.html` leaves no policy in the cache: the next request gets the policy with the hash", async () => {
        const app = await readyApp();
        const page = join(bundleRoot(), "index.html");
        const html = await Bun.file(page).text();
        rmSync(page);
        expect((await app.request("/gui/")).status).toBe(404);
        await Bun.write(page, html);
        const recovered = await app.request("/gui/");
        expect(recovered.status).toBe(200);
        expect(recovered.headers.get("Content-Security-Policy")).toContain(cspSource(THEME_SCRIPT));
    });

    test("the page: /gui/ has `Cache-Control: no-cache` and a CSP of its own origin that permits WebAssembly, not `eval`, its inline script by hash, and no remote content (scenarios: The page, Content of another host)", async () => {
        const app = await readyApp();
        const response = await app.request("/gui/");
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(INDEX_HTML);
        expect(response.headers.get("Cache-Control")).toBe("no-cache");
        expect(response.headers.get("Content-Type")).toStartWith("text/html");
        expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(response.headers.get("Content-Security-Policy")).toBe(
            `default-src 'self'; script-src 'self' 'wasm-unsafe-eval' ${cspSource(THEME_SCRIPT)}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        );
        // A browser replaces the policy of its stored page only with the policy that the 304 carries.
        const unchanged = await app.request("/gui/", { headers: { "If-None-Match": response.headers.get("ETag") ?? "" } });
        expect(unchanged.status).toBe(304);
        expect(unchanged.headers.get("Content-Security-Policy")).toBe(response.headers.get("Content-Security-Policy"));
    });

    test("a deep link: /gui/analyses/a1 answers 200 with index.html and the CSP of the page", async () => {
        const app = await readyApp();
        const page = await app.request("/gui/");
        for (const path of ["/gui/analyses/a1", "/gui/analyses/a1/", "/gui/index.html", "/gui/settings"]) {
            const response = await app.request(path);
            expect(response.status).toBe(200);
            expect(await response.text()).toBe(INDEX_HTML);
            expect(response.headers.get("Content-Security-Policy")).toBe(page.headers.get("Content-Security-Policy"));
            expect(response.headers.get("Cache-Control")).toBe("no-cache");
        }
    });

    test("a hashed asset: the content type, nosniff, `Cache-Control: public, max-age=31536000, immutable`, and the site CSP on scripts", async () => {
        const app = await readyApp();
        const page = await app.request("/gui/");
        const siteCsp = page.headers.get("Content-Security-Policy");
        const script = await app.request("/gui/assets/index-a1b2.js");
        expect(script.status).toBe(200);
        expect(await script.text()).toBe(BUNDLE["assets/index-a1b2.js"]);
        expect(script.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
        expect(script.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(script.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
        expect(script.headers.get("Content-Security-Policy")).toBe(siteCsp);
        const unchanged = await app.request("/gui/assets/index-a1b2.js", { headers: { "If-None-Match": script.headers.get("ETag") ?? "" } });
        expect(unchanged.status).toBe(304);
        expect(unchanged.headers.get("Content-Security-Policy")).toBe(siteCsp);
        const style = await app.request("/gui/assets/index-a1b2.css");
        expect(style.headers.get("Content-Type")).toStartWith("text/css");
        expect(style.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    });

    test("a file outside assets/ gets `Cache-Control: no-cache` and its content type", async () => {
        const app = await readyApp();
        const response = await app.request("/gui/favicon.svg");
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toStartWith("image/svg+xml");
        expect(response.headers.get("Cache-Control")).toBe("no-cache");
        expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    });

    /** The headers that himmel gives the same page in its browser tests (`HTML_FRAME_HEADERS` in `config/vite.ts`). */
    const FRAME_HEADERS = {
        "content-security-policy":
            "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'unsafe-inline' blob: data:; img-src blob: data:; font-src blob: data:; media-src blob: data:; worker-src blob: data:; form-action 'none'; frame-ancestors 'self'",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "x-dns-prefetch-control": "off",
        "cache-control": "no-cache",
    };
    const FRAME_HTML = "<!doctype html><title>File</title><script>parent.postMessage('ready', '*')</script>";

    test("the page of the frame: the exact headers on a GET, a HEAD, a range, and a 304 (scenarios: The page of the frame, The page of the frame did not change)", async () => {
        const app = await readyApp();
        await Bun.write(join(bundleRoot(), "html-frame.html"), FRAME_HTML);
        const page = await app.request("/gui/html-frame.html");
        const etag = page.headers.get("ETag") ?? "";
        const type = "text/html; charset=utf-8";
        const size = String(FRAME_HTML.length);
        const served = { ...FRAME_HEADERS, etag, "content-type": type, "accept-ranges": "bytes" };

        expect(page.status).toBe(200);
        expect(await page.text()).toBe(FRAME_HTML);
        expect(page.headers.toJSON()).toEqual({ ...served, "content-length": size });

        const head = await app.request("/gui/html-frame.html", { method: "HEAD" });
        expect(head.status).toBe(200);
        expect(await head.text()).toBe("");
        expect(head.headers.toJSON()).toEqual({ ...served, "content-length": size });

        const part = await app.request("/gui/html-frame.html", { headers: { Range: "bytes=0-8" } });
        expect(part.status).toBe(206);
        expect(await part.text()).toBe(FRAME_HTML.slice(0, 9));
        expect(part.headers.toJSON()).toEqual({ ...served, "content-length": "9", "content-range": `bytes 0-8/${size}` });

        const unchanged = await app.request("/gui/html-frame.html", { headers: { "If-None-Match": etag } });
        expect(unchanged.status).toBe(304);
        expect(unchanged.headers.toJSON()).toEqual({ ...FRAME_HEADERS, etag });
    });

    test("each form of the path that names the page of the frame gives it with its headers (scenario: A different form of the path)", async () => {
        const app = await readyApp();
        await Bun.write(join(bundleRoot(), "html-frame.html"), FRAME_HTML);
        const page = await app.request("/gui/html-frame.html");
        for (const path of ["/gui//html-frame.html", "/gui/html-frame.html/", "/gui/%68tml-frame.html", "/gui/html-frame.html?a=1"]) {
            const response = await app.request(path);
            expect({ path, status: response.status, body: await response.text() }).toEqual({ path, status: 200, body: FRAME_HTML });
            expect(response.headers.toJSON()).toEqual(page.headers.toJSON());
        }
    });

    test("each other HTML file of the bundle keeps `sandbox`, also one with the same name in a folder or in capital letters (scenario: A different HTML file)", async () => {
        const app = await readyApp();
        for (const path of ["other.html", "HTML-FRAME.HTML", "docs/html-frame.html", "assets/html-frame.html"]) {
            await Bun.write(join(bundleRoot(), path), FRAME_HTML);
            const response = await app.request(`/gui/${path}`);
            expect({ path, status: response.status, csp: response.headers.get("Content-Security-Policy") }).toEqual({ path, status: 200, csp: "sandbox" });
            expect(response.headers.get("Referrer-Policy")).toBeNull();
            expect(response.headers.get("X-DNS-Prefetch-Control")).toBeNull();
        }
    });

    test("a bundle with no page of the frame gives index.html with its own policy (scenario: A bundle with no page of the frame)", async () => {
        const app = await readyApp();
        const page = await app.request("/gui/");
        const response = await app.request("/gui/html-frame.html");
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(INDEX_HTML);
        expect(response.headers.toJSON()).toEqual(page.headers.toJSON());
        expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    });

    test("an absent path under assets/, and the assets folder itself, answer 404", async () => {
        const app = await readyApp();
        for (const path of ["/gui/assets/index-old.js", "/gui/assets/x/y.js", "/gui/assets", "/gui/assets/"]) {
            expect({ path, status: (await app.request(path)).status }).toEqual({ path, status: 404 });
        }
    });

    test("a path that leaves the bundle answers 404: `..`, an encoded separator, and a bad escape", async () => {
        writeFileSync(join(base, "license-key"), "lk_secret");
        const app = await readyApp();
        const paths = [
            "/gui/%2e%2e/license-key",
            "/gui/%2e%2e/%2e%2e/license-key",
            "/gui/assets/%2e%2e/%2e%2e/%2e%2e/license-key",
            "/gui/..%2F..%2Flicense-key",
            "/gui/assets%2F..%2F..%2F..%2Flicense-key",
            "/gui/..%5C..%5Clicense-key",
            "/gui/a%00b",
            "/gui/%ZZ",
        ];
        for (const path of paths) {
            const response = await app.request(path);
            expect({ path, status: response.status }).toEqual({ path, status: 404 });
            expect(await response.text()).not.toContain("lk_secret");
        }
    });

    test("a symbolic link inside the bundle to a file or a folder outside answers 404", async () => {
        const app = await readyApp();
        symlinkSync(join(outside, "secret.txt"), join(bundleRoot(), "secret.txt"));
        symlinkSync(outside, join(bundleRoot(), "away"));
        mkdirSync(join(bundleRoot(), "assets", "nested"));
        symlinkSync(join(outside, "secret.txt"), join(bundleRoot(), "assets", "nested", "s.js"));
        for (const path of ["/gui/secret.txt", "/gui/away/secret.txt", "/gui/away", "/gui/assets/nested/s.js"]) {
            const response = await app.request(path);
            expect({ path, status: response.status }).toEqual({ path, status: 404 });
            expect(await response.text()).not.toContain("secret");
        }
    });

    test("a folder of the bundle outside assets/ gives index.html", async () => {
        const app = await readyApp();
        mkdirSync(join(bundleRoot(), "docs"));
        const response = await app.request("/gui/docs");
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(INDEX_HTML);
    });
});
