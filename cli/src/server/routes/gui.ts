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
  --secondary-foreground: oklch(0.372 0.039 257.3);
  --inflexa-text-secondary: oklch(0.372 0.039 257.3);
  --muted-foreground: oklch(0.49 0.041 257.4);
  --border: oklch(0.929 0.013 255.5);
  --input: oklch(0.654 0.02 252.9);
  --ring: oklch(0.345 0.189 271.8);
  --destructive: oklch(0.487 0.198 27.3);
  --inflexa-tint-destructive-medium: oklch(0.94 0.02 13.6);
  --inflexa-text-warning: oklch(0.43 0.09 75.83);
  --inflexa-tint-warning: oklch(0.952 0.027 85.9);
  --inflexa-code-ground: var(--secondary);
  --inflexa-code-ink: oklch(0.254 0.011 254);
  --inflexa-shadow-xs: 0 1px 2px oklch(0 0 0 / 0.03);
  --inflexa-shadow-lg: 0 8px 24px oklch(0 0 0 / 0.08);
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
    --secondary-foreground: oklch(0.85 0.008 270);
    --inflexa-text-secondary: oklch(0.88 0.006 270);
    --muted-foreground: oklch(0.695 0.015 270);
    --border: oklch(0.335 0.016 270);
    --input: oklch(0.52 0.016 270);
    --ring: oklch(0.77 0.116 272);
    --destructive: oklch(0.725 0.17 25.331);
    --inflexa-tint-destructive-medium: oklch(0.269 0.02 344.2);
    --inflexa-text-warning: oklch(0.75 0.14 60);
    --inflexa-tint-warning: oklch(0.298 0.017 45);
    --inflexa-code-ground: oklch(0.271 0.015 256.8);
    --inflexa-code-ink: oklch(0.783 0.023 248.1);
    --inflexa-shadow-xs: 0 1px 2px oklch(0 0 0 / 0.25);
    --inflexa-shadow-lg: 0 8px 24px oklch(0 0 0 / 0.5);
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
  max-width: 26rem;
  padding: 2rem;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) + 4px);
  box-shadow: var(--inflexa-shadow-lg);
}
.wordmark { display: block; height: 1.75rem; width: auto; margin-bottom: 1.5rem; }
.wordmark .inf { fill: var(--primary); }
#view > * { margin: 0; }
#view > * + * { margin-top: 0.75rem; }
h1 { font-size: 1.25rem; line-height: 1.75rem; font-weight: 600; letter-spacing: -0.01em; }
p { color: var(--inflexa-text-secondary); }
.notice {
  padding: 0.625rem 0.75rem;
  border-radius: var(--radius);
  background: var(--inflexa-tint-warning);
  color: var(--inflexa-text-warning);
}
#view:not(:has(form)) > .notice { background: var(--inflexa-tint-destructive-medium); color: var(--destructive); }
code {
  display: block;
  padding: 0.75rem 1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--inflexa-code-ground);
  color: var(--inflexa-code-ink);
  font: 600 1.5rem/2rem ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  letter-spacing: 0.15em;
  text-align: center;
}
button, a.button, input {
  height: 2.25rem;
  border-radius: calc(var(--radius) - 2px);
  font: inherit;
  transition: background-color 0.15s, box-shadow 0.15s, border-color 0.15s;
}
button, a.button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 0.625rem;
  border: 1px solid transparent;
  background: var(--primary);
  color: var(--primary-foreground);
  font-weight: 500;
  white-space: nowrap;
  text-decoration: none;
  cursor: pointer;
}
button:hover, a.button:hover { background: var(--inflexa-primary-hover); }
button:active, a.button:active { transform: translateY(1px); }
#view > button, #view > a.button { display: flex; width: 100%; }
form { display: flex; flex-wrap: wrap; gap: 0.5rem; }
#view > .or { display: flex; align-items: center; gap: 0.75rem; margin-block: 1.25rem; color: var(--muted-foreground); }
#view > .or::before, #view > .or::after { content: ""; flex: 1; border-top: 1px solid var(--border); }
progress { display: block; width: 100%; height: 0.5rem; accent-color: var(--primary); }
#view:has(> button, > a.button) form button { background: var(--secondary); color: var(--secondary-foreground); }
#view:has(> button, > a.button) form button:hover { background: var(--inflexa-secondary-hover); }
input {
  font-size: 1rem;
  flex: 1 1 12rem;
  min-width: 0;
  padding: 0 0.625rem;
  border: 1px solid var(--input);
  background: transparent;
  color: var(--foreground);
  box-shadow: var(--inflexa-shadow-xs);
}
input::placeholder { color: var(--muted-foreground); }
/* Forced colors drop the box-shadow ring and paint the transparent outline, thus the focus stays visible there. */
:is(button, a.button, input):focus-visible { outline: 2px solid transparent; outline-offset: 2px; border-color: var(--ring); box-shadow: 0 0 0 3px color-mix(in oklch, var(--ring) 50%, transparent); }
@media (prefers-color-scheme: dark) {
  input { background: color-mix(in oklch, var(--input) 30%, transparent); }
}
/* Below 16 px, iOS zooms the page into a field that takes the focus. */
@media (min-width: 48rem) {
  input { font-size: 0.875rem; }
}
@media (max-width: 30rem) {
  body { place-items: start center; padding-top: 2rem; }
  main { padding: 1.5rem; }
  form button { flex: 1 1 100%; }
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
    return { state: "error", message: "The Inflexa server does not answer. Start Inflexa Pro again." };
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
function orLine(parent) {
  add(parent, "p", "or").className = "or";
}
function megabytes(bytes) {
  return (bytes / 1000000).toFixed(1) + " MB";
}
function downloadView(parent, download) {
  add(parent, "p", "Inflexa downloads Inflexa Pro.");
  const bar = add(parent, "progress");
  bar.setAttribute("aria-label", "Download of Inflexa Pro");
  if (download.totalBytes !== null) {
    bar.max = download.totalBytes;
    bar.value = download.bytes;
  }
  add(parent, "p", download.totalBytes === null ? megabytes(download.bytes) : megabytes(download.bytes) + " of " + megabytes(download.totalBytes));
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
      add(view, "p", "This browser is not signed in to the Inflexa server. Start Inflexa Pro again.");
      break;
    case "checking":
      if (state.download) downloadView(view, state.download);
      else add(view, "p", "Inflexa checks your license, and it gets Inflexa Pro when necessary.");
      break;
    case "signed_out":
      if (state.notice) add(view, "p", state.notice).className = "notice";
      add(view, "p", "Sign in with an account that has a license seat, or enter a license key.");
      signInButton(view);
      orLine(view);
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
        orLine(view);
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

/** The Inflexa wordmark of `components/brand/inflexa-logo.tsx` of himmel. */
const WORDMARK = `<svg class="wordmark" viewBox="100 60 1300 390" role="img" aria-label="Inflexa"><g class="inf"><g transform="translate(150.972671, 351.749973)"><path d="M 28.125 0 L 28.125 -182.40625 L 66.234375 -182.40625 L 66.234375 0 Z M 47.359375 -207.203125 C 39.960938 -207.203125 33.734375 -209.601562 28.671875 -214.40625 C 23.617188 -219.21875 21.09375 -225.445312 21.09375 -233.09375 C 21.09375 -240.738281 23.617188 -246.96875 28.671875 -251.78125 C 33.734375 -256.59375 39.960938 -259 47.359375 -259 C 55.003906 -259 61.296875 -256.59375 66.234375 -251.78125 C 71.171875 -246.96875 73.640625 -240.738281 73.640625 -233.09375 C 73.640625 -225.445312 71.171875 -219.21875 66.234375 -214.40625 C 61.296875 -209.601562 55.003906 -207.203125 47.359375 -207.203125 Z"/></g><g transform="translate(245.691852, 351.749973)"><path d="M 28.125 0 L 28.125 -182.40625 L 65.484375 -182.40625 L 65.484375 -155.03125 L 71.40625 -155.03125 C 74.863281 -162.425781 81.03125 -169.332031 89.90625 -175.75 C 98.789062 -182.164062 111.988281 -185.375 129.5 -185.375 C 143.3125 -185.375 155.582031 -182.289062 166.3125 -176.125 C 177.039062 -169.957031 185.488281 -161.257812 191.65625 -150.03125 C 197.820312 -138.8125 200.90625 -125.304688 200.90625 -109.515625 L 200.90625 0 L 162.796875 0 L 162.796875 -106.5625 C 162.796875 -122.34375 158.847656 -133.992188 150.953125 -141.515625 C 143.066406 -149.046875 132.21875 -152.8125 118.40625 -152.8125 C 102.613281 -152.8125 89.96875 -147.628906 80.46875 -137.265625 C 70.976562 -126.910156 66.234375 -111.863281 66.234375 -92.125 L 66.234375 0 Z"/></g><g transform="translate(468.059965, 351.749973)"><path d="M 61.046875 0 L 61.046875 -150.21875 L 9.984375 -150.21875 L 9.984375 -182.40625 L 61.046875 -182.40625 L 61.046875 -222.375 C 61.046875 -233.46875 64.375 -242.34375 71.03125 -249 C 77.695312 -255.664062 86.582031 -259 97.6875 -259 L 144.671875 -259 L 144.671875 -226.8125 L 109.890625 -226.8125 C 102.734375 -226.8125 99.15625 -223.109375 99.15625 -215.703125 L 99.15625 -182.40625 L 151.703125 -182.40625 L 151.703125 -150.21875 L 99.15625 -150.21875 L 99.15625 0 Z"/></g></g><g fill="currentColor"><g transform="translate(620.871072, 351.749973)"><path d="M 28.125 0 L 28.125 -259 L 66.234375 -259 L 66.234375 0 Z"/></g><g transform="translate(715.590253, 351.749973)"><path d="M 111.734375 5.1875 C 93.234375 5.1875 77.078125 1.300781 63.265625 -6.46875 C 49.453125 -14.238281 38.660156 -25.21875 30.890625 -39.40625 C 23.117188 -53.59375 19.234375 -70.054688 19.234375 -88.796875 L 19.234375 -93.234375 C 19.234375 -112.234375 23.054688 -128.820312 30.703125 -143 C 38.359375 -157.1875 49.03125 -168.164062 62.71875 -175.9375 C 76.40625 -183.707031 92.253906 -187.59375 110.265625 -187.59375 C 127.773438 -187.59375 143.128906 -183.707031 156.328125 -175.9375 C 169.523438 -168.164062 179.820312 -157.375 187.21875 -143.5625 C 194.613281 -129.75 198.3125 -113.59375 198.3125 -95.09375 L 198.3125 -80.65625 L 58.09375 -80.65625 C 58.582031 -64.625 63.945312 -51.859375 74.1875 -42.359375 C 84.425781 -32.867188 97.191406 -28.125 112.484375 -28.125 C 126.785156 -28.125 137.570312 -31.328125 144.84375 -37.734375 C 152.125 -44.148438 157.738281 -51.550781 161.6875 -59.9375 L 193.140625 -43.65625 C 189.679688 -36.75 184.679688 -29.472656 178.140625 -21.828125 C 171.609375 -14.179688 163.039062 -7.765625 152.4375 -2.578125 C 141.832031 2.597656 128.265625 5.1875 111.734375 5.1875 Z M 58.453125 -109.890625 L 159.46875 -109.890625 C 158.476562 -123.703125 153.539062 -134.492188 144.65625 -142.265625 C 135.78125 -150.035156 124.191406 -153.921875 109.890625 -153.921875 C 95.585938 -153.921875 83.929688 -150.035156 74.921875 -142.265625 C 65.921875 -134.492188 60.429688 -123.703125 58.453125 -109.890625 Z"/></g><g transform="translate(919.82846, 351.749973)"><path d="M 12.578125 0 L 82.140625 -92.125 L 14.0625 -182.40625 L 58.828125 -182.40625 L 106.5625 -116.921875 L 112.484375 -116.921875 L 160.203125 -182.40625 L 205.34375 -182.40625 L 136.90625 -92.125 L 206.453125 0 L 160.953125 0 L 112.484375 -66.96875 L 106.5625 -66.96875 L 58.09375 0 Z"/></g><g transform="translate(1135.536618, 351.749973)"><path d="M 84.734375 5.1875 C 71.660156 5.1875 60.003906 2.96875 49.765625 -1.46875 C 39.523438 -5.914062 31.382812 -12.457031 25.34375 -21.09375 C 19.300781 -29.726562 16.28125 -40.210938 16.28125 -52.546875 C 16.28125 -65.117188 19.300781 -75.535156 25.34375 -83.796875 C 31.382812 -92.066406 39.644531 -98.296875 50.125 -102.484375 C 60.613281 -106.679688 72.519531 -108.78125 85.84375 -108.78125 L 141.34375 -108.78125 L 141.34375 -120.625 C 141.34375 -131.226562 138.132812 -139.734375 131.71875 -146.140625 C 125.300781 -152.554688 115.4375 -155.765625 102.125 -155.765625 C 89.050781 -155.765625 79.0625 -152.679688 72.15625 -146.515625 C 65.25 -140.347656 60.679688 -132.332031 58.453125 -122.46875 L 22.9375 -133.9375 C 25.894531 -143.800781 30.640625 -152.742188 37.171875 -160.765625 C 43.710938 -168.785156 52.410156 -175.257812 63.265625 -180.1875 C 74.117188 -185.125 87.191406 -187.59375 102.484375 -187.59375 C 126.171875 -187.59375 144.796875 -181.546875 158.359375 -169.453125 C 171.921875 -157.367188 178.703125 -140.226562 178.703125 -118.03125 L 178.703125 -42.921875 C 178.703125 -35.515625 182.15625 -31.8125 189.0625 -31.8125 L 204.609375 -31.8125 L 204.609375 0 L 176.125 0 C 167.488281 0 160.457031 -2.21875 155.03125 -6.65625 C 149.601562 -11.09375 146.890625 -17.140625 146.890625 -24.796875 L 146.890625 -25.90625 L 141.34375 -25.90625 C 139.363281 -22.195312 136.398438 -17.875 132.453125 -12.9375 C 128.515625 -8.007812 122.71875 -3.753906 115.0625 -0.171875 C 107.414062 3.398438 97.304688 5.1875 84.734375 5.1875 Z M 90.28125 -26.265625 C 105.570312 -26.265625 117.90625 -30.644531 127.28125 -39.40625 C 136.65625 -48.164062 141.34375 -60.191406 141.34375 -75.484375 L 141.34375 -79.1875 L 88.0625 -79.1875 C 77.945312 -79.1875 69.804688 -77.023438 63.640625 -72.703125 C 57.472656 -68.390625 54.390625 -62.039062 54.390625 -53.65625 C 54.390625 -45.257812 57.59375 -38.59375 64 -33.65625 C 70.414062 -28.726562 79.175781 -26.265625 90.28125 -26.265625 Z"/></g></g></svg>`;

const ACTIVATION_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Inflexa Pro</title><link rel="icon" href="/favicon.ico"><style>${ACTIVATION_STYLE}</style></head>
<body><main>${WORDMARK}<div id="view"><h1>Inflexa Pro</h1><p>Inflexa checks your license.</p></div></main><script>${ACTIVATION_SCRIPT}</script></body>
</html>
`;

/**
 * The 64 px PNG of the icon of the macOS app: the `ic12` entry of `launcher/macos/Inflexa Pro.app/Contents/Resources/AppIcon.icns`.
 * The server answers it at `/favicon.ico`. A browser asks for this path for each page of the origin that links no icon,
 * thus a bundle of Inflexa Pro without its own icon shows it too, and a browser reads a PNG under this name.
 */
export const FAVICON_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAQKADAAQAAAABAAAAQAAAAABGUUKwAAAEwklEQVR4Ae1ZXWgcVRT+Zndns7vNZhOTVptajCVVQikFRUHwj4JSRR+KpeCLUCv48yT0QUR8EfFV8K8PvmnER9FHRURUiFatVYvWmtifxMTY1jSbn92dmV3PN5tpZkOy2TuZpEznHlg6uXPm3Hu+851zz701aiKIsSRi7LvrugZAMyDmCOgUiDkBoBmgGRBzBHQKxJwAugjqFNApEHMEdArEnAB6F4h9CqSCpMCpEQtffluCaRp44O4sbrwhGcRM4G8mLzr4YqiEyQsOeKFpyM92gP6+FB7dm1OyqwzA6ISN1965jKnpKnidevxkBa8e6URH+8aQaeJfB6+8OYWxCQcJ35QVq4a5UpsyAD4TrQF3asR2nc9mDOSyBsb+cTA6LvBvkHz69bzrPOc3U/VfOm0gLWzk36qizICtm5NIyVe2DVSFAptyCXR3KeOous4r+uOTDpKScY5gvr03icMH82hLw2Vju6xFVZQBGOg3cehAHp9JJAjE/gdzuL5nY2sAnXSqNfRtS2HXTlPV5wZ9ZQAMYdkje7PYd18WCXn252GD5Q34QzBYsygDwBmrVXF8Id24CO/ZWw2LI3VYnqnmB8m2a/hPCmjFguQt0FWQlFqBQK6dJU5yzBM+O5zHJ1wLg9SqGEH+a+yt94r486zl5t29d2bw2L7Gree7E2V88PGs5KqB7k4DLzxdcHU/+Xwe33xfwsWpqmxbNXHcwObrErjrtgweEkaxqPrl9BkbRweLSPgAunDJwXypjgL1u7sWX1oC7pMH2rFnQIpCixKIAeOyFf01artR3rVzSQhk4pm5GkbO21IjDJQrCZQl2kcHp/HVsbLLBkaIv6TUrDNjDk6fncGxn8s48lSHALLoUKlcw/A5yy16nj+06TFuVua5XBTjC8KtkGMqEggALpy0rYoTfnp7E9M5vjfFOneLdz8sus5n2gz0bkmi0JFwo/i3bKFzpSqyMv77sIW33y/ipecKboNFW/y+RyLMqu8J9WmT0ibbX2dmsfITAI6pSCAAWp2AkWLDxK6NXdoT+9vBXYR7NmvEeWmqBj+axY8nyyA4J36rYOinMu65I+NO0d9n4vWXu65MR9fekPT74ZeyO3b77jSeeTzvdoOeEvsDFVmET+UrBV0WyW3SKr/4bKebm3SeQubc1JvC84c6hBUpt5iROUPH685Rhyxih+n98vJs+thAWxzz3vNf1WZo3QFg1X/4/pxQefmpNuUMMJLUSwpl2OjweSXxv/HvCCvprza+/KpW+6rF91wg83v3rc2blS3d9bCSAaVKDdZCjrc4zZrU1h8A2aoK+ebTNBRSAS2MyLaKSvOVtWqliV5CaN3gYBPdq/Fq3QG4Gk6pzKkBUEHrWtTVDLgWo6riU+wZEOgswE6NBw/287yaWioc53vu5zyiriYq+jxG0zaFN8FrlUD3Ab/+YWF6pn4rvFVOdzu2N+LIa2ue5XkY4tX5ngGzaY/Om97hc3V9nuZ4nvefAP1O8tR4Se4TKD1yl3DLzc27TP+3yz0HAmA5Q1Edi30N0ABElbphrVszICwko2pHMyCqkQtr3ZoBYSEZVTuaAVGNXFjr1gwIC8mo2tEMiGrkwlq3ZkBYSEbVjmZAVCMX1rr/BwzZgVpI1RTqAAAAAElFTkSuQmCC",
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
