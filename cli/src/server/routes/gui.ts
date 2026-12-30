import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";

import { Hono, type Context } from "hono";

import { getLogger } from "../../lib/log.ts";
import { canonicalPathAsync } from "../../lib/paths.ts";
import { classifyRealPath, type ReadRoot } from "../../modules/analysis/boundary.ts";
import type { LicenseGate } from "../../modules/license/gate.ts";
import { apiError, isSafeId, pathSegments, type ServerEnv } from "../http.ts";
import { DEFAULT_FILE_ROUTE_OPTS, isSandboxedFileName, serveFile, unreadable, type FileRouteOpts } from "./files.ts";

/** The folder of the bundle whose files have a hash in their name. Vite writes them there. */
const HASHED_DIR = "assets";

const IMMUTABLE_HEADERS: Readonly<Record<string, string>> = { "Cache-Control": "public, max-age=31536000, immutable" };

/** The page of the bundle that holds an HTML file of an analysis in a frame of the app. */
const HTML_FRAME = "html-frame.html";

/**
 * The file in the page is untrusted. `sandbox` with no `allow-same-origin` gives the page an origin of its own, thus its
 * scripts reach no data of the app, also when a person opens the page alone. The page of himmel holds the same policy in a
 * `<meta>`, without `sandbox` and `frame-ancestors`, which a `<meta>` cannot set. Its tests use these headers
 * (`HTML_FRAME_HEADERS` in `config/vite.ts`), thus the two change together.
 * The policy has no `base-uri`, because the page sets a `<base>` in the frame of the file. `nosniff` is here too, because
 * `serveFile` does not set it on a 304.
 */
const HTML_FRAME_HEADERS: Readonly<Record<string, string>> = {
    "Content-Security-Policy": [
        "sandbox allow-scripts",
        "default-src 'none'",
        "script-src 'unsafe-inline' 'unsafe-eval' blob: data:",
        "style-src 'unsafe-inline' blob: data:",
        "img-src blob: data:",
        "font-src blob: data:",
        "media-src blob: data:",
        "worker-src blob: data:",
        "form-action 'none'",
        "frame-ancestors 'self'",
    ].join("; "),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-DNS-Prefetch-Control": "off",
    "Cache-Control": "no-cache",
};

/** The style of the activation page, with the theme values of Inflexa Pro (`packages/ui/src/theme.css` of himmel) and the system fonts. */
const ACTIVATION_STYLE = `
:root {
  color-scheme: light dark;
  --radius: 0.5rem;
  --background: oklch(0.985 0.003 106.4);
  --foreground: oklch(0.208 0.04 265.8);
  --card: oklch(1 0 0);
  --primary: oklch(0.564 0.189 271.8);
  --inflexa-primary-hover: oklch(0.528 0.174 271.2);
  --primary-foreground: oklch(1 0 0);
  --secondary: oklch(0.955 0.003 84.6);
  --inflexa-secondary-hover: oklch(0.918 0.005 75.7);
  --inflexa-text-secondary: oklch(0.372 0.039 257.3);
  --muted-foreground: oklch(0.49 0.041 257.4);
  --border: oklch(0.929 0.013 255.5);
  --inflexa-border-emphasis: oklch(0.711 0.035 256.8);
  --inflexa-surface-3: oklch(0.926 0.005 78.3);
  --ring: oklch(0.345 0.189 271.8);
  --destructive: oklch(0.487 0.198 27.3);
  --inflexa-tint-destructive: oklch(0.966 0.016 11.8);
  --inflexa-status-success: oklch(0.61 0.17 149.2);
  --inflexa-status-warning: oklch(0.66 0.1385 75.83);
  --inflexa-tint-warning: oklch(0.952 0.027 85.9);
  --inflexa-shadow-xs: 0 1px 2px oklch(0 0 0 / 0.03);
  --inflexa-shadow-md: 0 4px 12px oklch(0 0 0 / 0.06);
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: oklch(0.175 0.014 270);
    --foreground: oklch(0.93 0.006 270);
    --card: oklch(0.215 0.016 270);
    --primary: oklch(0.65 0.18 272);
    --inflexa-primary-hover: oklch(0.678 0.163 271.8);
    --primary-foreground: oklch(0.175 0.014 270);
    --secondary: oklch(0.255 0.016 270);
    --inflexa-secondary-hover: oklch(0.289 0.016 270);
    --inflexa-text-secondary: oklch(0.88 0.006 270);
    --muted-foreground: oklch(0.695 0.015 270);
    --border: oklch(0.335 0.016 270);
    --inflexa-border-emphasis: oklch(0.42 0.018 270);
    --inflexa-surface-3: oklch(0.32 0.016 270);
    --ring: oklch(0.77 0.116 272);
    --destructive: oklch(0.725 0.17 25.331);
    --inflexa-tint-destructive: oklch(0.269 0.02 344.2);
    --inflexa-status-success: oklch(0.65 0.16 155);
    --inflexa-status-warning: oklch(0.75 0.14 60);
    --inflexa-tint-warning: oklch(0.298 0.017 45);
    --inflexa-shadow-xs: 0 1px 2px oklch(0 0 0 / 0.25);
    --inflexa-shadow-md: 0 4px 12px oklch(0 0 0 / 0.45);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 1rem;
  background: var(--background);
  color: var(--foreground);
  font: 400 0.875rem/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  -webkit-font-smoothing: antialiased;
}
main {
  width: 100%;
  max-width: 25rem;
  padding: 2rem;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) + 4px);
  box-shadow: var(--inflexa-shadow-md);
}
.wordmark { display: block; height: 1.5rem; width: auto; }
.wordmark .inf { fill: var(--primary); }
#view { display: flex; flex-direction: column; }
:where(#view) > * { margin: 0; }
h1 { margin-top: 1.75rem; font-size: 1.125rem; line-height: 1.3; font-weight: 600; }
.lead { margin-top: 0.5rem; line-height: 1.55; color: var(--muted-foreground); }
.notice, .warning {
  margin-top: 0.75rem;
  padding: 0.75rem;
  border-radius: var(--radius);
  font-size: 0.8125rem;
  line-height: 1.5;
}
.notice { background: var(--inflexa-tint-destructive); color: var(--destructive); }
.warning {
  background: var(--inflexa-tint-warning);
  border: 1px solid color-mix(in oklch, var(--inflexa-status-warning) 35%, transparent);
  color: var(--inflexa-text-secondary);
}
.warning b { font-weight: 600; color: var(--foreground); }
button, input {
  height: 2.5rem;
  border-radius: calc(var(--radius) - 2px);
  font: inherit;
  transition: background-color 0.15s, box-shadow 0.15s, border-color 0.15s;
}
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 0.875rem;
  border: 1px solid transparent;
  background: var(--primary);
  color: var(--primary-foreground);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
button:hover { background: var(--inflexa-primary-hover); }
button:active { transform: translateY(1px); }
#view > button, .waiting { display: flex; width: 100%; margin-top: 1.5rem; }
#view > .warning + button { margin-top: 1.25rem; }
.waiting {
  height: 2.5rem;
  align-items: center;
  justify-content: center;
  gap: 0.625rem;
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) - 2px);
  background: var(--secondary);
  color: var(--inflexa-text-secondary);
  font-weight: 500;
}
.spinner {
  width: 1rem;
  height: 1rem;
  border: 3px solid var(--inflexa-surface-3);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: spin 0.9s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
.hint { margin-top: 0.625rem; font-size: 0.8125rem; color: var(--muted-foreground); }
.hint a { display: block; text-decoration: none; }
.hint a:hover { text-decoration: underline; }
a { color: var(--primary); }
.or {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  margin-block: 1.25rem;
  color: var(--muted-foreground);
  font-size: 0.6875rem;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.or::before, .or::after { content: ""; flex: 1; border-top: 1px solid var(--border); }
form { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0.5rem; }
form button { border-color: var(--border); background: var(--secondary); color: var(--foreground); }
form button:hover { background: var(--inflexa-secondary-hover); }
input {
  font-size: 1rem;
  min-width: 0;
  padding: 0 0.75rem;
  border: 1px solid var(--inflexa-border-emphasis);
  background: var(--background);
  color: var(--foreground);
  box-shadow: var(--inflexa-shadow-xs);
}
input::placeholder { color: var(--muted-foreground); }
input.invalid { border-color: var(--destructive); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.8125rem; }
.field-error { margin-top: 0.5rem; font-size: 0.8125rem; color: var(--destructive); }
/* Forced colors drop the box-shadow ring and paint the transparent outline, thus the focus stays visible there. */
:is(button, input):focus-visible { outline: 2px solid transparent; outline-offset: 2px; border-color: var(--ring); box-shadow: 0 0 0 3px color-mix(in oklch, var(--ring) 50%, transparent); }
.active { display: flex; align-items: center; gap: 0.5rem; margin-top: 0.625rem; color: var(--muted-foreground); }
.active::before { content: ""; width: 0.75rem; height: 0.375rem; margin-bottom: 0.1875rem; border-left: 2.5px solid var(--inflexa-status-success); border-bottom: 2.5px solid var(--inflexa-status-success); transform: rotate(-45deg); }
.download { display: flex; flex-direction: column; gap: 0.5rem; margin-top: 1.5rem; }
.download .row { display: flex; justify-content: space-between; font-size: 0.8125rem; }
.download .row span:first-child { font-weight: 500; }
.download .row span:last-child, .download > p { color: var(--muted-foreground); font-variant-numeric: tabular-nums; }
.download > p { margin: 0; font-size: 0.78rem; }
.bar { height: 4px; border-radius: 2px; background: var(--inflexa-surface-3); overflow: hidden; }
.bar > div { height: 100%; border-radius: 2px; background: var(--primary); }
.bar.unknown > div { width: 33%; animation: slide 1.4s ease-in-out infinite; }
@keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(300%); } }
.stopped {
  display: flex;
  gap: 0.625rem;
  margin-top: 1.5rem;
  padding: 0.75rem;
  border-radius: var(--radius);
  background: var(--inflexa-tint-destructive);
  border: 1px solid color-mix(in oklch, var(--destructive) 35%, transparent);
}
.stopped::before {
  content: "!";
  flex: none;
  display: grid;
  place-items: center;
  width: 1rem;
  height: 1rem;
  margin-top: 0.125rem;
  border: 2px solid var(--destructive);
  border-radius: 50%;
  color: var(--destructive);
  font-size: 0.625rem;
  font-weight: 700;
}
.stopped p { margin: 0; font-size: 0.8125rem; font-weight: 500; }
.stopped p + p { margin-top: 0.25rem; font-size: 0.78rem; font-weight: 400; line-height: 1.5; color: var(--muted-foreground); }
.actions { display: flex; justify-content: flex-end; margin-top: 1.25rem; }
.actions button { height: 2.25rem; padding: 0 1rem; }
@media (prefers-reduced-motion: reduce) {
  .spinner, .bar.unknown > div { animation-duration: 3s; }
}
/* Below 16 px, iOS zooms the page into a field that takes the focus. */
@media (min-width: 48rem) {
  input { font-size: 0.875rem; }
}
@media (max-width: 30rem) {
  body { place-items: start center; padding-top: 2rem; }
  main { padding: 1.5rem; }
  form { grid-template-columns: 1fr; }
}
`;

/**
 * The script of the activation page. It reads the state from `/api/v1/license` each 2 s, which the session cookie
 * reaches and `/gui/` does not. It writes text through `textContent` only. It draws the page again only when the state
 * changes, thus a key that the person types stays in the field.
 */
const ACTIVATION_SCRIPT = `
const view = document.getElementById("view");
let shown = "";
let last = null;
let typedKey = "";
let keyError = "";
function add(parent, tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className !== undefined) node.className = className;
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
    return { state: "error", message: "The Inflexa server does not answer. Start Inflexa Pro again." };
  }
}
function megabytes(bytes) {
  return (bytes / 1000000).toFixed(0) + " MB";
}
function amount(download) {
  return download.totalBytes === null ? megabytes(download.bytes) : megabytes(download.bytes) + " of " + megabytes(download.totalBytes);
}
function lead(parent) {
  add(parent, "p", "Sign in with an account that has a license seat, or enter a license key.", "lead");
}
function orLine(parent) {
  add(parent, "p", "or", "or");
}
function keyForm(parent, refused) {
  const form = add(parent, "form");
  const field = add(form, "input");
  field.placeholder = "License key";
  field.autocomplete = "off";
  field.spellcheck = false;
  field.setAttribute("aria-label", "License key");
  field.value = typedKey;
  field.addEventListener("input", () => {
    typedKey = field.value;
  });
  add(form, "button", "Use the key");
  const error = refused || keyError;
  if (error) {
    field.className = "invalid";
    field.setAttribute("aria-invalid", "true");
    add(parent, "p", error, "field-error");
  }
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const answer = await call("POST", "/api/v1/license/key", { key: field.value });
    if (answer.state === "error") {
      keyError = answer.message;
      shown = "";
      render(last);
      return;
    }
    keyError = "";
    render(answer);
  });
}
// A browser blocks a tab that a script opens after an await. Thus the click opens a blank tab at once, and the
// address of the sign-in page goes into it when the server gives it.
async function startSignIn(path) {
  const tab = window.open("", "_blank");
  if (tab) tab.opener = null;
  const state = await call("POST", path);
  if (tab) {
    if (state.state === "signing_in" && state.verificationUri.startsWith("https://")) tab.location.href = state.verificationUri;
    else tab.close();
  }
  render(state);
}
function signInButton(parent, label, path) {
  add(parent, "button", label).addEventListener("click", () => void startSignIn(path));
}
function activeLine(parent, license) {
  if (license) add(parent, "p", license.account ? "License active · " + license.account : "License active", "active");
}
function downloadView(parent, download) {
  const box = add(parent, "div", undefined, "download");
  const row = add(box, "div", undefined, "row");
  add(row, "span", "Downloading Inflexa Pro");
  add(row, "span", amount(download));
  const bar = add(box, "div", undefined, "bar");
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-label", "Download of Inflexa Pro");
  const fill = add(bar, "div");
  if (download.totalBytes === null) {
    bar.classList.add("unknown");
  } else {
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", String(download.totalBytes));
    bar.setAttribute("aria-valuenow", String(download.bytes));
    fill.style.width = Math.min(100, (download.bytes / download.totalBytes) * 100) + "%";
  }
  add(box, "p", "The setup opens when the download ends.");
}
function stoppedView(parent, state) {
  const box = add(parent, "div", undefined, "stopped");
  const text = add(box, "div");
  add(text, "p", "The download stopped at " + amount(state.download) + ".");
  add(text, "p", "The connection ended before the download was complete. Inflexa starts the download again.");
  const actions = add(parent, "div", undefined, "actions");
  add(actions, "button", "Try again").addEventListener("click", async () => render(await call("POST", "/api/v1/license/check")));
}
function render(state) {
  const key = JSON.stringify([state, keyError]);
  if (key === shown) return;
  shown = key;
  last = state;
  if (state.state === "ready") {
    location.reload();
    return;
  }
  view.replaceChildren();
  add(view, "h1", "Inflexa Pro");
  switch (state.state) {
    case "no_session":
      add(view, "p", "This browser is not signed in to the Inflexa server. Start Inflexa Pro again.", "lead");
      break;
    case "checking":
      activeLine(view, state.license);
      if (state.download) downloadView(view, state.download);
      else if (state.license) add(view, "p", "Inflexa gets Inflexa Pro.", "lead");
      else add(view, "p", "Inflexa checks your license, and it gets Inflexa Pro when necessary.", "lead");
      break;
    case "signed_out":
      lead(view);
      if (state.notice && !state.keyRefused) add(view, "p", state.notice, "notice");
      signInButton(view, "Sign in", "/api/v1/license/sign-in");
      orLine(view);
      keyForm(view, state.keyRefused ? state.notice : "");
      break;
    case "signing_in": {
      lead(view);
      const waiting = add(view, "div", undefined, "waiting");
      add(waiting, "span", undefined, "spinner");
      add(waiting, "span", "Waiting for the sign-in");
      const hint = add(view, "p", "Finish the sign-in in the browser tab that opened. ", "hint");
      if (state.verificationUri.startsWith("https://")) {
        const link = add(hint, "a", "Open it again");
        link.href = state.verificationUri;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      orLine(view);
      keyForm(view, "");
      break;
    }
    case "unlicensed": {
      const warning = add(view, "p", undefined, "warning");
      if (state.byKey) {
        warning.append("This license key has no license seat. Ask the admin of your team for a seat, or enter a different key.");
      } else {
        if (state.email) add(warning, "b", state.email);
        warning.append((state.email ? " has" : "This account has") + " no license seat. Ask the admin of your team for a seat, or enter a key.");
      }
      signInButton(view, state.byKey ? "Sign in" : "Sign in with another account", "/api/v1/license/switch-account");
      orLine(view);
      keyForm(view, "");
      break;
    }
    case "failed":
      if (state.download) {
        activeLine(view, state.license);
        stoppedView(view, state);
        break;
      }
      add(view, "p", state.message, "notice");
      add(view, "p", "Load this page again to try again.", "lead");
      break;
    default:
      add(view, "p", state.message || "The server gave a state that this page does not know.", "notice");
  }
}
async function poll() {
  render(await call("GET", "/api/v1/license"));
}
void call("POST", "/api/v1/license/check").then(render);
setInterval(poll, 2000);
`;

/** The Inflexa wordmark of `components/brand/inflexa-logo.tsx` of himmel. */
const WORDMARK = `<svg class="wordmark" viewBox="100 60 1300 390" role="img" aria-label="Inflexa"><g class="inf"><g transform="translate(150.972671, 351.749973)"><path d="M 28.125 0 L 28.125 -182.40625 L 66.234375 -182.40625 L 66.234375 0 Z M 47.359375 -207.203125 C 39.960938 -207.203125 33.734375 -209.601562 28.671875 -214.40625 C 23.617188 -219.21875 21.09375 -225.445312 21.09375 -233.09375 C 21.09375 -240.738281 23.617188 -246.96875 28.671875 -251.78125 C 33.734375 -256.59375 39.960938 -259 47.359375 -259 C 55.003906 -259 61.296875 -256.59375 66.234375 -251.78125 C 71.171875 -246.96875 73.640625 -240.738281 73.640625 -233.09375 C 73.640625 -225.445312 71.171875 -219.21875 66.234375 -214.40625 C 61.296875 -209.601562 55.003906 -207.203125 47.359375 -207.203125 Z"/></g><g transform="translate(245.691852, 351.749973)"><path d="M 28.125 0 L 28.125 -182.40625 L 65.484375 -182.40625 L 65.484375 -155.03125 L 71.40625 -155.03125 C 74.863281 -162.425781 81.03125 -169.332031 89.90625 -175.75 C 98.789062 -182.164062 111.988281 -185.375 129.5 -185.375 C 143.3125 -185.375 155.582031 -182.289062 166.3125 -176.125 C 177.039062 -169.957031 185.488281 -161.257812 191.65625 -150.03125 C 197.820312 -138.8125 200.90625 -125.304688 200.90625 -109.515625 L 200.90625 0 L 162.796875 0 L 162.796875 -106.5625 C 162.796875 -122.34375 158.847656 -133.992188 150.953125 -141.515625 C 143.066406 -149.046875 132.21875 -152.8125 118.40625 -152.8125 C 102.613281 -152.8125 89.96875 -147.628906 80.46875 -137.265625 C 70.976562 -126.910156 66.234375 -111.863281 66.234375 -92.125 L 66.234375 0 Z"/></g><g transform="translate(468.059965, 351.749973)"><path d="M 61.046875 0 L 61.046875 -150.21875 L 9.984375 -150.21875 L 9.984375 -182.40625 L 61.046875 -182.40625 L 61.046875 -222.375 C 61.046875 -233.46875 64.375 -242.34375 71.03125 -249 C 77.695312 -255.664062 86.582031 -259 97.6875 -259 L 144.671875 -259 L 144.671875 -226.8125 L 109.890625 -226.8125 C 102.734375 -226.8125 99.15625 -223.109375 99.15625 -215.703125 L 99.15625 -182.40625 L 151.703125 -182.40625 L 151.703125 -150.21875 L 99.15625 -150.21875 L 99.15625 0 Z"/></g></g><g fill="currentColor"><g transform="translate(620.871072, 351.749973)"><path d="M 28.125 0 L 28.125 -259 L 66.234375 -259 L 66.234375 0 Z"/></g><g transform="translate(715.590253, 351.749973)"><path d="M 111.734375 5.1875 C 93.234375 5.1875 77.078125 1.300781 63.265625 -6.46875 C 49.453125 -14.238281 38.660156 -25.21875 30.890625 -39.40625 C 23.117188 -53.59375 19.234375 -70.054688 19.234375 -88.796875 L 19.234375 -93.234375 C 19.234375 -112.234375 23.054688 -128.820312 30.703125 -143 C 38.359375 -157.1875 49.03125 -168.164062 62.71875 -175.9375 C 76.40625 -183.707031 92.253906 -187.59375 110.265625 -187.59375 C 127.773438 -187.59375 143.128906 -183.707031 156.328125 -175.9375 C 169.523438 -168.164062 179.820312 -157.375 187.21875 -143.5625 C 194.613281 -129.75 198.3125 -113.59375 198.3125 -95.09375 L 198.3125 -80.65625 L 58.09375 -80.65625 C 58.582031 -64.625 63.945312 -51.859375 74.1875 -42.359375 C 84.425781 -32.867188 97.191406 -28.125 112.484375 -28.125 C 126.785156 -28.125 137.570312 -31.328125 144.84375 -37.734375 C 152.125 -44.148438 157.738281 -51.550781 161.6875 -59.9375 L 193.140625 -43.65625 C 189.679688 -36.75 184.679688 -29.472656 178.140625 -21.828125 C 171.609375 -14.179688 163.039062 -7.765625 152.4375 -2.578125 C 141.832031 2.597656 128.265625 5.1875 111.734375 5.1875 Z M 58.453125 -109.890625 L 159.46875 -109.890625 C 158.476562 -123.703125 153.539062 -134.492188 144.65625 -142.265625 C 135.78125 -150.035156 124.191406 -153.921875 109.890625 -153.921875 C 95.585938 -153.921875 83.929688 -150.035156 74.921875 -142.265625 C 65.921875 -134.492188 60.429688 -123.703125 58.453125 -109.890625 Z"/></g><g transform="translate(919.82846, 351.749973)"><path d="M 12.578125 0 L 82.140625 -92.125 L 14.0625 -182.40625 L 58.828125 -182.40625 L 106.5625 -116.921875 L 112.484375 -116.921875 L 160.203125 -182.40625 L 205.34375 -182.40625 L 136.90625 -92.125 L 206.453125 0 L 160.953125 0 L 112.484375 -66.96875 L 106.5625 -66.96875 L 58.09375 0 Z"/></g><g transform="translate(1135.536618, 351.749973)"><path d="M 84.734375 5.1875 C 71.660156 5.1875 60.003906 2.96875 49.765625 -1.46875 C 39.523438 -5.914062 31.382812 -12.457031 25.34375 -21.09375 C 19.300781 -29.726562 16.28125 -40.210938 16.28125 -52.546875 C 16.28125 -65.117188 19.300781 -75.535156 25.34375 -83.796875 C 31.382812 -92.066406 39.644531 -98.296875 50.125 -102.484375 C 60.613281 -106.679688 72.519531 -108.78125 85.84375 -108.78125 L 141.34375 -108.78125 L 141.34375 -120.625 C 141.34375 -131.226562 138.132812 -139.734375 131.71875 -146.140625 C 125.300781 -152.554688 115.4375 -155.765625 102.125 -155.765625 C 89.050781 -155.765625 79.0625 -152.679688 72.15625 -146.515625 C 65.25 -140.347656 60.679688 -132.332031 58.453125 -122.46875 L 22.9375 -133.9375 C 25.894531 -143.800781 30.640625 -152.742188 37.171875 -160.765625 C 43.710938 -168.785156 52.410156 -175.257812 63.265625 -180.1875 C 74.117188 -185.125 87.191406 -187.59375 102.484375 -187.59375 C 126.171875 -187.59375 144.796875 -181.546875 158.359375 -169.453125 C 171.921875 -157.367188 178.703125 -140.226562 178.703125 -118.03125 L 178.703125 -42.921875 C 178.703125 -35.515625 182.15625 -31.8125 189.0625 -31.8125 L 204.609375 -31.8125 L 204.609375 0 L 176.125 0 C 167.488281 0 160.457031 -2.21875 155.03125 -6.65625 C 149.601562 -11.09375 146.890625 -17.140625 146.890625 -24.796875 L 146.890625 -25.90625 L 141.34375 -25.90625 C 139.363281 -22.195312 136.398438 -17.875 132.453125 -12.9375 C 128.515625 -8.007812 122.71875 -3.753906 115.0625 -0.171875 C 107.414062 3.398438 97.304688 5.1875 84.734375 5.1875 Z M 90.28125 -26.265625 C 105.570312 -26.265625 117.90625 -30.644531 127.28125 -39.40625 C 136.65625 -48.164062 141.34375 -60.191406 141.34375 -75.484375 L 141.34375 -79.1875 L 88.0625 -79.1875 C 77.945312 -79.1875 69.804688 -77.023438 63.640625 -72.703125 C 57.472656 -68.390625 54.390625 -62.039062 54.390625 -53.65625 C 54.390625 -45.257812 57.59375 -38.59375 64 -33.65625 C 70.414062 -28.726562 79.175781 -26.265625 90.28125 -26.265625 Z"/></g></g></svg>`;

const ACTIVATION_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Inflexa Pro</title><link rel="icon" href="/favicon.ico"><style>${ACTIVATION_STYLE}</style></head>
<body><main>${WORDMARK}<div id="view"><h1>Inflexa Pro</h1><p class="lead">Inflexa checks your license.</p></div></main><script>${ACTIVATION_SCRIPT}</script></body>
</html>
`;

/**
 * The 64 px PNG of the icon of the macOS app: the `ic12` entry of `launcher/macos/Inflexa Pro.app/Contents/Resources/AppIcon.icns`.
 * The server answers it at `/favicon.ico`. A browser asks for this path for each page of the origin that links no icon,
 * thus a bundle of Inflexa Pro without its own icon shows it too, and a browser reads a PNG under this name.
 */
export const FAVICON_PNG = Buffer.from(
    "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",
    "base64",
);

/** The CSP source of an inline script or style: the SHA-256 of its exact text. */
function hashSource(text: string): string {
    return `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
}

/** The activation page runs its own inline script and style, and it connects only to the API of this origin. */
const ACTIVATION_HEADERS: Readonly<Record<string, string>> = {
    "Content-Security-Policy": `default-src 'none'; script-src ${hashSource(ACTIVATION_SCRIPT)}; style-src ${hashSource(ACTIVATION_STYLE)}; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
};

/**
 * The CSP of the `index.html` of a bundle. The page shows data of an analysis, thus it loads content of this origin only.
 * Each other source is one that the app uses: each inline script of the file by its hash, `'wasm-unsafe-eval'` for
 * the WebAssembly module of its code highlighter, the inline styles of its components, the images in the page (`data:`)
 * and in its memory (`blob:`), and a font in its style sheet (`data:`). `base-uri`, `form-action`, and `frame-ancestors`
 * do not fall back to `default-src`. `complete` is false when the file did not read, thus the policy holds no hash.
 */
async function pageCsp(indexPath: string): Promise<{ readonly csp: string; readonly complete: boolean }> {
    let complete = true;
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
            complete = false;
            hashes.length = 0;
            return "";
        });
    const csp = [
        "default-src 'self'",
        `script-src 'self' 'wasm-unsafe-eval'${hashes.map((hash) => ` ${hash}`).join("")}`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
    ].join("; ");
    return { csp, complete };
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
 * bundle, a file of the bundle gets its type, `nosniff`, and its cache rule, `html-frame.html` gets
 * {@link HTML_FRAME_HEADERS}, and each other path gets `index.html` for the client routes of the app. A hashed asset that
 * the bundle lacks comes from the bundle that this process served before its last update. A path that leaves the bundle,
 * and a hashed asset of neither bundle, get 404: an old tab must not cache `index.html` as an immutable script.
 */
export function guiRoutes(gate: Pick<LicenseGate, "state" | "activate">, opts: FileRouteOpts = DEFAULT_FILE_ROUTE_OPTS): Hono<ServerEnv> {
    const routes = new Hono<ServerEnv>();
    let page: { readonly root: string; readonly readRoot: ReadRoot } | null = null;
    const cspCache = new Map<string, { csp: string | null }>();

    async function pageOf(root: string): Promise<NonNullable<typeof page>> {
        if (page?.root !== root) page = { root, readRoot: { text: root, canonical: await canonicalPathAsync(root) } };
        return page;
    }

    async function cspOf(root: string, keepRoots: readonly (string | undefined)[]): Promise<string> {
        for (const cachedRoot of cspCache.keys()) {
            if (cachedRoot !== root && !keepRoots.includes(cachedRoot)) cspCache.delete(cachedRoot);
        }
        // Capture the entry before the await so a root swap during pageCsp never stores old hashes on the new root.
        let entry = cspCache.get(root);
        if (entry === undefined) {
            entry = { csp: null };
            cspCache.set(root, entry);
        }
        if (entry.csp !== null) return entry.csp;
        const { csp, complete } = await pageCsp(join(root, "index.html"));
        if (complete) entry.csp = csp;
        return csp;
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
        const current = await pageOf(state.root);
        const { readRoot } = current;
        const keepRoots = [state.root, state.previousRoot];
        const serveIndex = async (): Promise<Response> => {
            const indexPath = join(state.root, "index.html");
            const csp = await cspOf(state.root, keepRoots);
            return serveFile(c, opts, [readRoot], indexPath, "index.html", {
                download: false,
                headers: { "Content-Security-Policy": csp },
                notAFile: noFile,
            });
        };
        const hashed = segments[0] === HASHED_DIR;
        if (segments.length === 0 || (segments.length === 1 && segments[0] === "index.html")) return serveIndex();

        const path: readonly string[] = segments;
        const isHtmlFrame = path.length === 1 && path[0] === HTML_FRAME;
        /** The file of `path` in the bundle of `bundleRoot`, or `absent()` when the bundle has none. */
        async function serveFrom(bundleRoot: ReadRoot, absent: () => Promise<Response> | Response): Promise<Response> {
            const target = join(bundleRoot.text, ...path);
            const verdict = await classifyRealPath([bundleRoot], target);
            if (verdict.isErr()) return unreadable(c, verdict.error.cause);
            switch (verdict.value.type) {
                case "outside":
                    return noFile(c);
                case "absent":
                    return absent();
                case "in": {
                    const isDir = await stat(verdict.value.realPath).then(
                        (facts) => facts.isDirectory(),
                        () => false,
                    );
                    if (isDir) return hashed ? noFile(c) : serveIndex();
                    const name = path[path.length - 1] ?? "";
                    const cspHeaders: Readonly<Record<string, string>> = isSandboxedFileName(name)
                        ? {}
                        : { "Content-Security-Policy": await cspOf(bundleRoot.text, keepRoots) };
                    const headers: Readonly<Record<string, string>> = isHtmlFrame
                        ? HTML_FRAME_HEADERS
                        : hashed
                          ? { ...IMMUTABLE_HEADERS, ...cspHeaders }
                          : cspHeaders;
                    return serveFile(c, opts, [bundleRoot], target, name, {
                        download: false,
                        headers,
                        notAFile: noFile,
                    });
                }
                default: {
                    const exhaustive: never = verdict.value;
                    throw new Error(`unhandled real-path verdict: ${JSON.stringify(exhaustive)}`);
                }
            }
        }

        const previousRoot = state.previousRoot;
        return serveFrom(readRoot, async () => {
            if (!hashed) return serveIndex();
            // A tab that loaded the bundle before the last update asks for the hashed files of that bundle. The name of
            // such a file holds the hash of its content, thus a file of the previous bundle is still the file that the
            // tab wants. Only the hashed files: each other path gives the page of the served bundle.
            if (previousRoot === undefined) return noFile(c);
            return serveFrom({ text: previousRoot, canonical: await canonicalPathAsync(previousRoot) }, () => noFile(c));
        });
    });

    return routes;
}
