import { realpathSync } from "node:fs";

import { err, ok, Result } from "neverthrow";

import type { BinaryInstall, InstallChannel } from "../../api/server.ts";
import { isCompiledBinary } from "../../lib/install_context.ts";

/** The path segments of `path`, on either separator, with the empty ones dropped. */
function segments(path: string): string[] {
    return path
        .replaceAll("\\", "/")
        .split("/")
        .filter((segment) => segment.length > 0);
}

/**
 * True when `parts` holds `first` and then `second` after it. Both npm and Homebrew are recognized by a
 * PAIR of segments rather than by one: a lone `node_modules` says nothing about which package owns the
 * file, and a lone `Cellar` is a directory name that any tree can carry.
 */
function hasOrderedSegments(parts: string[], first: string, second: (part: string) => boolean): boolean {
    const start = parts.indexOf(first);
    return start >= 0 && parts.slice(start + 1).some(second);
}

/** `path` with its links resolved, or `path` itself when it does not resolve. */
export function resolvedPath(path: string): string {
    return Result.fromThrowable(
        () => realpathSync(path),
        () => undefined,
    )().unwrapOr(path);
}

/**
 * The install channel of the running binary, or of `execPath` when a test gives one.
 *
 * Derived from the path, not from a marker the installer writes. A marker would be correct only for an
 * install made after the marker shipped, and every machine that already has inflexa would report
 * `unknown` forever. The path is a fact about EVERY install, old ones included. `deno`, `bun`, and `uv`
 * read the path for the same reason.
 *
 * The path is resolved through its symbolic links first, because Homebrew's own entry is a link: a user
 * runs `<prefix>/bin/inflexa`, and only the target under `<prefix>/Cellar/inflexa/<version>/bin/` names
 * the channel. A path that cannot resolve is read as it stands, which costs at most a `homebrew` install
 * read as `installer`.
 */
export function installChannel(execPath: string = process.execPath): InstallChannel {
    if (!isCompiledBinary()) return "source";

    const parts = segments(resolvedPath(execPath));

    // The wrapper spawns the binary out of the platform package it resolved
    // (`node_modules/@inflexa-ai/inflexa-<platform>-<arch>/bin/`), and its postinstall fallback puts one
    // under `node_modules/@inflexa-ai/inflexa/bin-fallback/`. The pnpm layout nests a second
    // `node_modules` above the same scope directory, so the ORDER of the two segments is what both
    // layouts share.
    if (hasOrderedSegments(parts, "node_modules", (part) => part === "@inflexa-ai")) return "npm";

    // The formula installs to `<prefix>/Cellar/inflexa/<version>/bin/inflexa` on macOS and on Linux
    // alike, so the pair is the same on both.
    if (hasOrderedSegments(parts, "Cellar", (part) => part === "inflexa")) return "homebrew";

    return "installer";
}

/** The formula of the tap that `.github/workflows/homebrew.yml` publishes. The macOS launcher names the same one. */
const HOMEBREW_FORMULA = "inflexa-ai/tap/inflexa";

/** The package of the npm channel, at its newest version. The macOS launcher names the same one. */
const NPM_PACKAGE = "@inflexa-ai/inflexa@latest";

/**
 * The command that updates an install of `channel`, or `null` when inflexa updates itself there.
 *
 * A channel whose package manager owns the file gets the command of that manager, never a replacement
 * written behind its back: the manager's records would then describe a file that is no longer on disk.
 */
export function upgradeInstruction(channel: InstallChannel): string | null {
    switch (channel) {
        case "installer":
            return null;
        case "homebrew":
            return "brew upgrade inflexa";
        case "npm":
            return `npm install -g ${NPM_PACKAGE}`;
        case "source":
            return "git pull";
        default: {
            const unreachable: never = channel;
            throw new Error(`unhandled install channel: ${String(unreachable)}`);
        }
    }
}

/** The binary of this process and its channel, for the discovery file and the messages that compare two binaries. */
export function ownInstall(): BinaryInstall {
    return { path: process.execPath, channel: installChannel() };
}

/**
 * The path that runs the installed inflexa after an update of `execPath`. Homebrew installs each version into a keg of
 * its own, `<prefix>/Cellar/inflexa/<version>/`, and `brew cleanup` deletes the old keg. `execPath` of a compiled
 * binary names the keg even when the person ran the link in `<prefix>/bin`, thus a Homebrew install maps to its `opt`
 * link, which `brew upgrade` moves to the new keg. npm writes the new binary at the same path, and the swap of the
 * installer writes the same file, thus each other install keeps `execPath`.
 */
export function stableExecutable(execPath: string = process.execPath): string {
    if (installChannel(execPath) !== "homebrew") return execPath;
    const parts = segments(resolvedPath(execPath));
    const cellar = parts.indexOf("Cellar");
    // `<prefix>/Cellar/<formula>/<version>/<path in the keg>`. Each other layout has no `opt` link that this can name.
    if (cellar < 0 || parts[cellar + 1] !== "inflexa" || parts.length < cellar + 4) return execPath;
    return `/${[...parts.slice(0, cellar), "opt", "inflexa", ...parts.slice(cellar + 3)].join("/")}`;
}

/** A command of a package manager that updates inflexa, and the variables that it adds to the environment of the server. */
export type ManagerCommand = {
    readonly cmd: readonly string[];
    readonly env: Readonly<Record<string, string>>;
};

/**
 * The command that updates the Homebrew or npm install at `execPath`, the same command that the macOS launcher runs, or
 * the reason for a person that there is none.
 *
 * Homebrew refreshes a tap before an upgrade only after `HOMEBREW_AUTO_UPDATE_SECS`, 24 hours by default. A tap that is
 * older than the release would install an older version, thus the command refreshes the taps first. npm runs only for a
 * global install, `<prefix>/lib/node_modules`, and `--prefix` keeps the update in that folder when the `npm` of the PATH
 * belongs to a different Node.js.
 */
export function managerCommand(
    channel: Extract<InstallChannel, "homebrew" | "npm">,
    execPath: string = process.execPath,
    which: (name: string) => string | null = (name) => Bun.which(name),
): Result<ManagerCommand, string> {
    const parts = segments(resolvedPath(execPath));
    switch (channel) {
        case "homebrew": {
            const cellar = parts.indexOf("Cellar");
            if (cellar < 0) return err(`Inflexa cannot update ${execPath}: it is not in a Homebrew Cellar.`);
            return ok({
                cmd: [`/${[...parts.slice(0, cellar), "bin", "brew"].join("/")}`, "upgrade", HOMEBREW_FORMULA],
                env: { HOMEBREW_AUTO_UPDATE_SECS: "0" },
            });
        }
        case "npm": {
            const modules = parts.indexOf("node_modules");
            if (modules < 1 || parts[modules - 1] !== "lib") {
                return err(`Inflexa cannot update ${execPath}: it is an npm install outside the global folder of npm. Update it with npm.`);
            }
            const npm = which("npm");
            if (npm === null) return err("Inflexa cannot update its npm install: the server finds no npm on its PATH.");
            return ok({ cmd: [npm, "install", "--global", "--prefix", `/${parts.slice(0, modules - 1).join("/")}`, NPM_PACKAGE], env: {} });
        }
        default: {
            const unreachable: never = channel;
            throw new Error(`unhandled manager channel: ${String(unreachable)}`);
        }
    }
}
