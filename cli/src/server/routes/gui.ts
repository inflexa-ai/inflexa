import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";

import { Hono, type Context } from "hono";

import { getLogger } from "../../lib/log.ts";
import { canonicalPathAsync } from "../../lib/paths.ts";
import { classifyRealPath, type ReadRoot } from "../../modules/analysis/boundary.ts";
import type { LicenseGate } from "../../modules/license/gate.ts";
import { apiError, isSafeId, pathSegments, type ServerEnv } from "../http.ts";
import { DEFAULT_FILE_ROUTE_OPTS, serveFile, unreadable, type FileRouteOpts } from "./files.ts";

/** The folder of the bundle whose files have a hash in their name. Vite writes them there. */
const HASHED_DIR = "assets";

const IMMUTABLE_HEADERS: Readonly<Record<string, string>> = { "Cache-Control": "public, max-age=31536000, immutable" };

const ACTIVATION_STYLE = `
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { margin: 0; display: grid; place-items: center; min-height: 100vh; }
main { max-width: 32rem; padding: 2rem; }
h1 { font-size: 1.4rem; }
code { font-size: 1.3rem; letter-spacing: 0.1em; }
form { display: flex; gap: 0.5rem; margin-top: 1rem; }
input { flex: 1; padding: 0.4rem; }
button, a.button { padding: 0.4rem 0.8rem; }
.notice { color: #b45309; }
`;

/**
 * The script of the activation page. It reads the state from `/api/v1/license` each 2 s, which the session cookie
 * reaches and `/gui/` does not. It writes text through `textContent` only. It draws the page again only when the state
 * changes, thus a key that the person types stays in the field.
 */
const ACTIVATION_SCRIPT = `
const view = document.getElementById("view");
let shown = "";
function add(parent, tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  parent.appendChild(node);
  return node;
}
async function call(method, path, body) {
  try {
    const response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 401) return { state: "no_session" };
    const answer = await response.json().catch(() => null);
    if (!response.ok) return { state: "error", message: (answer && answer.message) || "The server answered HTTP " + response.status + "." };
    return answer;
  } catch {
    return { state: "error", message: "The Inflexa server does not answer. Run \\"inflexa gui\\" in a terminal." };
  }
}
function keyForm(parent) {
  const form = add(parent, "form");
  const field = add(form, "input");
  field.placeholder = "License key";
  field.autocomplete = "off";
  add(form, "button", "Use the key");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    render(await call("POST", "/api/v1/license/key", { key: field.value }));
  });
}
function signInButton(parent) {
  const button = add(parent, "button", "Sign in");
  button.addEventListener("click", async () => render(await call("POST", "/api/v1/license/sign-in")));
}
function render(state) {
  const key = JSON.stringify(state);
  if (key === shown) return;
  shown = key;
  if (state.state === "ready") {
    location.reload();
    return;
  }
  view.replaceChildren();
  add(view, "h1", "Inflexa Pro");
  switch (state.state) {
    case "no_session":
      add(view, "p", "This browser is not signed in to the Inflexa server. Run \\"inflexa gui\\" in a terminal.");
      break;
    case "checking":
      add(view, "p", "Inflexa checks your license, and it gets Inflexa Pro when necessary.");
      break;
    case "signed_out":
      if (state.notice) add(view, "p", state.notice).className = "notice";
      add(view, "p", "Sign in with an account that has a license seat, or enter a license key.");
      signInButton(view);
      keyForm(view);
      break;
    case "signing_in": {
      add(view, "p", "Open the sign-in page, and confirm this code:");
      add(add(view, "p"), "code", state.userCode);
      if (state.verificationUri.startsWith("https://")) {
        const link = add(view, "a", "Open the sign-in page");
        link.className = "button";
        link.href = state.verificationUri;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      add(view, "p", "You can also enter a license key.");
      keyForm(view);
      break;
    }
    case "unlicensed":
      add(view, "p", "Your account has no license for Inflexa Pro. Ask an organization admin for a license seat, or write to sales@inflexa.ai.");
      add(view, "p", "After you get a seat, load this page again. You can also enter a license key.");
      keyForm(view);
      break;
    case "failed":
      add(view, "p", state.message).className = "notice";
      add(view, "p", "Load this page again to try again.");
      break;
    default:
      add(view, "p", state.message || "The server gave a state that this page does not know.").className = "notice";
  }
}
async function poll() {
  render(await call("GET", "/api/v1/license"));
}
void call("POST", "/api/v1/license/check").then(render);
setInterval(poll, 2000);
`;

const ACTIVATION_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Inflexa Pro</title><style>${ACTIVATION_STYLE}</style></head>
<body><main id="view"><h1>Inflexa Pro</h1><p>Inflexa checks your license.</p></main><script>${ACTIVATION_SCRIPT}</script></body>
</html>
`;

/** The CSP source of an inline script or style: the SHA-256 of its exact text. */
function hashSource(text: string): string {
    return `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
}

/** The activation page runs its own inline script and style, and it connects only to the API of this origin. */
const ACTIVATION_HEADERS: Readonly<Record<string, string>> = {
    "Content-Security-Policy": `default-src 'none'; script-src ${hashSource(ACTIVATION_SCRIPT)}; style-src ${hashSource(ACTIVATION_STYLE)}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
};

/**
 * The CSP of the `index.html` of a bundle: scripts and connections of this origin, and each inline script of the file
 * by its hash. The inline theme script of the first paint thus runs, and an injected script does not. A plugin, a
 * `<base>` change, and a frame of the page in a different origin are refused too.
 */
async function pageCsp(indexPath: string): Promise<string> {
    const hashes: string[] = [];
    let text: string | null = null;
    const rewriter = new HTMLRewriter().on("script", {
        element(element) {
            if (element.hasAttribute("src")) return;
            text = "";
            element.onEndTag(() => {
                if (text !== null) hashes.push(hashSource(text));
                text = null;
            });
        },
        text(chunk) {
            if (text !== null) text += chunk.text;
        },
    });
    // A page that does not read gets no hash: its inline script then does not run, and the rest of the page does.
    await rewriter
        .transform(new Response(Bun.file(indexPath)))
        .text()
        .catch((cause: unknown) => {
            getLogger("server").warn({ err: cause, path: indexPath }, "could not read the inline scripts of index.html for its CSP");
            return "";
        });
    return `script-src 'self'${hashes.map((hash) => ` ${hash}`).join("")}; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`;
}

/**
 * The decoded segments of the path after `/gui/`, or `null` for a segment that does not decode or that is not one safe
 * segment. An empty segment, from a trailing `/` or a `//`, names no part of the path and is skipped.
 */
function guiSegments(c: Context): string[] | null {
    const segments = pathSegments(c, "gui")?.filter((segment) => segment !== "") ?? null;
    return segments !== null && segments.every(isSafeId) ? segments : null;
}

function noFile(c: Context<ServerEnv>): Response {
    return apiError(c, "not_found", "No file at the path.");
}

/**
 * The page at `/gui/`. Until the gate is `ready`, each path gives the activation page, and a request to an idle gate
 * starts the first activation. A retry needs a credential: the page posts `/api/v1/license/check` at each load. With a
 * bundle, a file of the bundle gets its type, `nosniff`, and its cache rule, and each other path gets `index.html`
 * for the client routes of the app. A path that leaves the bundle, and an absent hashed asset, get 404: an old tab
 * must not cache `index.html` as an immutable script.
 */
export function guiRoutes(gate: LicenseGate, opts: FileRouteOpts = DEFAULT_FILE_ROUTE_OPTS): Hono<ServerEnv> {
    const routes = new Hono<ServerEnv>();
    let page: { readonly root: string; readonly readRoot: ReadRoot; readonly csp: string } | null = null;

    async function pageOf(root: string): Promise<{ readonly readRoot: ReadRoot; readonly csp: string }> {
        if (page?.root !== root) {
            page = { root, readRoot: { text: root, canonical: await canonicalPathAsync(root) }, csp: await pageCsp(join(root, "index.html")) };
        }
        return page;
    }

    routes.get("/*", async (c) => {
        const state = gate.state();
        if (state.state === "idle") void gate.activate();
        if (state.state !== "ready") {
            for (const [name, value] of Object.entries(ACTIVATION_HEADERS)) c.header(name, value);
            return c.html(ACTIVATION_PAGE);
        }

        const segments = guiSegments(c);
        if (segments === null) return noFile(c);
        const { readRoot, csp } = await pageOf(state.root);
        const serveIndex = (): Promise<Response> =>
            serveFile(c, opts, [readRoot], join(state.root, "index.html"), "index.html", {
                download: false,
                headers: { "Content-Security-Policy": csp },
                notAFile: noFile,
            });
        const hashed = segments[0] === HASHED_DIR;
        if (segments.length === 0 || (segments.length === 1 && segments[0] === "index.html")) return serveIndex();

        const target = join(state.root, ...segments);
        const verdict = await classifyRealPath([readRoot], target);
        if (verdict.isErr()) return unreadable(c, verdict.error.cause);
        switch (verdict.value.type) {
            case "outside":
                return noFile(c);
            case "absent":
                return hashed ? noFile(c) : serveIndex();
            case "in": {
                const isDir = await stat(verdict.value.realPath).then(
                    (facts) => facts.isDirectory(),
                    () => false,
                );
                if (isDir) return hashed ? noFile(c) : serveIndex();
                return serveFile(c, opts, [readRoot], target, segments[segments.length - 1] ?? "", {
                    download: false,
                    headers: hashed ? IMMUTABLE_HEADERS : {},
                    notAFile: noFile,
                });
            }
            default: {
                const exhaustive: never = verdict.value;
                throw new Error(`unhandled real-path verdict: ${JSON.stringify(exhaustive)}`);
            }
        }
    });

    return routes;
}
