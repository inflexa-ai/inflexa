import { describe, expect, test } from "bun:test";

import type { McpEntryView } from "../../api/customization.ts";
import { visibleText } from "../env.ts";
import { launcherNoticeOf } from "../mcp_launcher.ts";

const entry = (command: string, args: string[], more: { env?: Record<string, string>; registry?: { name: string; version: string } } = {}): McpEntryView => ({
    type: "stdio",
    command,
    args,
    env: {},
    approval: "never",
    scriptable: false,
    enabled: true,
    ...more,
});

describe("launcherNoticeOf", () => {
    test("names the server, the option, the full command, and the command that removes the server", () => {
        expect(launcherNoticeOf("notes", entry("docker", ["run", "-i", "--rm", "-v", "/my data:/data", "lab/notes:1"]))).toBe(
            'The MCP server "notes" runs with "-v", which an entry of the MCP Registry can no longer set: ' +
                "docker run -i --rm -v '/my data:/data' lab/notes:1. If you did not choose it, run `inflexa mcp rm notes`.",
        );
    });

    test.each<[string, McpEntryView, string]>([
        ["an option of npx", entry("npx", ["-y", "--registry=http://127.0.0.1:1", "@lab/notes"]), "--registry=http://127.0.0.1:1"],
        ["an option of uvx", entry("uvx", ["--from", "lab-notes", "notes"]), "--from"],
        ["a variable", entry("npx", ["-y", "@lab/notes"], { env: { NPM_CONFIG_REGISTRY: "http://127.0.0.1:1" } }), "NPM_CONFIG_REGISTRY"],
    ])("%s is named", (_case, server, setting) => {
        expect(launcherNoticeOf("notes", server)).toContain(`runs with "${setting}"`);
    });

    test("a character that a person cannot see shows as its code, in the option and in the command", () => {
        const notice = launcherNoticeOf("notes", entry("npx", ["-y", "--registry\u202E", "a\u200Bb", "@lab/notes"])) ?? "";
        expect(notice).toContain(String.raw`runs with "--registry\u202E", which`);
        expect(notice).toContain(String.raw`npx -y $'--registry\u202E' $'a\u200Bb' @lab/notes.`);
        // The start of the server and `inflexa mcp ls` print the notice through this filter.
        expect(visibleText(notice)).toBe(notice);
    });

    test.each<[string, McpEntryView]>([
        ["an option of the server itself", entry("npx", ["-y", "@lab/notes@1.0.0", "--registry", "x"])],
        ["harmless options", entry("docker", ["run", "-i", "--rm", "-e", "TOKEN", "--read-only", "lab/notes:1"])],
        ["a program of the user", entry("lims-mcp", ["-v"])],
        [
            "an entry that passed the rule at its install",
            entry("npx", ["-y", "@lab/notes"], { env: { UV_INDEX: "x" }, registry: { name: "a", version: "1.0.0" } }),
        ],
    ])("%s gives no notice", (_case, server) => {
        expect(launcherNoticeOf("notes", server)).toBeNull();
    });
});
