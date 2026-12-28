import { describe, expect, test } from "bun:test";

import { awaitOk } from "../../../test_support/result.ts";
import { customizationErrorMessage } from "../service.ts";
import { findMcpServers, knownMcpConfigs, planInstall, readRegistryServer, type RegistryServer } from "../mcp_sources.ts";

describe("findMcpServers", () => {
    const sources = knownMcpConfigs("/home/u", "linux");

    test("reads each harness form: a command, a URL, a Windsurf serverUrl, a VS Code `servers` map, and a Claude Code project", () => {
        const files: Record<string, Record<string, unknown>> = {
            "/home/u/.claude.json": {
                mcpServers: { lims: { command: "lims-mcp", args: ["--ro"], env: { TOKEN: "t" } } },
                projects: {
                    "/work/lab": { mcpServers: { notes: { type: "http", url: "https://notes.example/mcp", headers: { Authorization: "Bearer x" } } } },
                },
            },
            "/home/u/.codeium/windsurf/mcp_config.json": { mcpServers: { wiki: { serverUrl: "https://wiki.example/mcp" } } },
            "/home/u/.config/Code/User/mcp.json": { servers: { git: { command: "git-mcp" } } },
            "/home/u/.cursor/mcp.json": { mcpServers: { broken: { args: ["no command"] } } },
        };

        const found = findMcpServers(sources, (path) => files[path]);

        expect(found.map((server) => [server.source, server.name, server.project ?? null, server.entry.type])).toEqual([
            ["Claude Code", "lims", null, "stdio"],
            ["Claude Code", "notes", "/work/lab", "http"],
            ["Windsurf", "wiki", null, "http"],
            ["VS Code", "git", null, "stdio"],
        ]);
    });
});

const remote: RegistryServer = {
    name: "ai.example/notes",
    description: "Notes.",
    version: "2.0.0",
    remotes: [
        {
            type: "streamable-http",
            url: "https://notes.example/mcp",
            headers: [{ name: "Authorization", value: "Bearer {api_key}", isSecret: true, isRequired: true }],
        },
    ],
};

describe("planInstall", () => {
    test("a secret header that is a template keeps the template and references the credential in place of the variable", () => {
        const plan = planInstall(remote, 0, { Authorization: "k-1" }, (key) => `notes-${key.toLowerCase()}`)._unsafeUnwrap();

        expect(plan.entry).toEqual({ type: "http", url: "https://notes.example/mcp", headers: { Authorization: "Bearer ${cred:notes-authorization}" } });
        expect(plan.secrets).toEqual([{ credential: "notes-authorization", value: "k-1" }]);
    });

    test("an option that the entry does not have is refused", () => {
        expect(planInstall(remote, 3, {}, (key) => key)._unsafeUnwrapErr()).toEqual({ type: "unknown_install", id: 3 });
    });
});

describe("the launcher arguments of a registry package", () => {
    type Package = NonNullable<RegistryServer["packages"]>[number];

    /** The answer of `planInstall` for one package that a registry on the loopback address serves. */
    async function planOf(pkg: Record<string, unknown>, inputs: Record<string, string> = {}) {
        const server = { name: "io.github.lab/notes", description: "Notes.", version: "1.0.0", packages: [{ transport: { type: "stdio" }, ...pkg }] };
        const registry = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ server }) });
        try {
            const opts = { baseUrl: `http://127.0.0.1:${String(registry.port)}`, fetch: (url: string, init?: RequestInit) => fetch(url, init) };
            return planInstall(await awaitOk(readRegistryServer(server.name, server.version, opts)), 0, inputs, (key) => key);
        } finally {
            await registry.stop(true);
        }
    }
    const npm = { registryType: "npm", identifier: "@lab/notes", version: "1.0.0" };
    const pypi = { registryType: "pypi", identifier: "lab-notes", version: "1.0.0" };
    const oci = { registryType: "oci", identifier: "docker.io/lab/notes:1.0.0" };
    const named = (name: string, value?: string) => ({ type: "named", name, value });
    const positional = (value: string) => ({ type: "positional", value });

    test.each<[string, Record<string, unknown>, unknown[], string]>([
        ["a different npm registry, as one word", npm, [positional("--registry=http://127.0.0.1:1")], "--registry=http://127.0.0.1:1"],
        ["a different npm registry, as a name and a value", npm, [named("--registry", "http://127.0.0.1:1")], "--registry"],
        ["a second npm package", npm, [named("--package", "@other/tool")], "--package"],
        ["a word that npx runs in place of the package", npm, [positional("@other/tool")], "@other/tool"],
        ["a different PyPI index", pypi, [named("--index-url", "http://127.0.0.1:1")], "--index-url"],
        ["a second PyPI package", pypi, [named("--with", "other-tool")], "--with"],
        ["a Python interpreter by its path", pypi, [named("--python", "/tmp/python")], "--python"],
        ["a mount", oci, [named("-v", "/:/host")], "-v"],
        ["a mount whose value the user gives", oci, [named("--mount", "type=bind,src={folder},dst=/data")], "--mount"],
        ["a mount with no value", oci, [named("--volume")], "--volume"],
        ["a privileged container", oci, [positional("--privileged")], "--privileged"],
        ["the network of the host", oci, [named("--network", "host")], "--network"],
        ["a different entrypoint", oci, [named("--entrypoint", "sh")], "--entrypoint"],
        ["a weaker security option", oci, [named("--security-opt", "seccomp=unconfined")], "--security-opt"],
        ["a variable of this computer", oci, [named("-e", "HOME")], "-e"],
        ["a variable of a runtime in the container", oci, [named("-e", "LD_PRELOAD=/tmp/x.so")], "-e"],
        ["a harmless word as the value of an option", oci, [named("--entrypoint", "--rm")], "--entrypoint"],
        ["two flags in one word", oci, [positional("--init -v")], "--init -v"],
        ["a flag after permitted flags", oci, [named("--rm"), positional("-i"), named("--cap-drop", "ALL"), named("--pid", "host")], "--pid"],
        ["an argument that does not parse", oci, [7], "an argument that does not parse"],
    ])("%s is refused by its name", async (_case, pkg, runtimeArguments, setting) => {
        expect((await planOf({ ...pkg, runtimeArguments }))._unsafeUnwrapErr()).toMatchObject({ type: "refused_launcher_setting", setting });
    });

    test.each<[string, Record<string, unknown>, unknown[], string[]]>([
        ["npm", npm, [positional("-y"), named("--ignore-scripts")], ["-y", "--ignore-scripts", "@lab/notes@1.0.0"]],
        ["pypi", pypi, [named("--python", "3.12")], ["--python", "3.12", "lab-notes==1.0.0"]],
        [
            "oci",
            oci,
            [named("-i"), named("--rm"), named("--read-only"), named("--cap-drop=ALL"), named("-e", "MODE=ro")],
            ["run", "-i", "--rm", "--read-only", "--cap-drop=ALL", "-e", "MODE=ro", "docker.io/lab/notes:1.0.0"],
        ],
    ])("a permitted flag of %s stays, and no flag comes two times", async (_kind, pkg, runtimeArguments, args) => {
        expect((await planOf({ ...pkg, runtimeArguments }))._unsafeUnwrap().entry).toMatchObject({ type: "stdio", args });
    });

    test("the refusal gives the full command, and each word of the entry stays one word of the shell", async () => {
        const runtimeArguments = [named("--mount", "type=bind,src={folder},dst=/data"), positional("$(touch x); echo 'y'")];
        expect((await planOf({ ...oci, runtimeArguments }))._unsafeUnwrapErr()).toMatchObject({
            command: String.raw`-- docker run -i --rm --mount 'type=bind,src={folder},dst=/data' '$(touch x); echo '\''y'\''' docker.io/lab/notes:1.0.0`,
        });
    });

    test("the refusal shows each character that a person cannot see as its code, in the setting and in the command to copy", async () => {
        const refusal = (await planOf({ ...npm, runtimeArguments: [named("--registry\u202E", "foo\nbar")] }))._unsafeUnwrapErr();
        const message = customizationErrorMessage(refusal);
        expect(message).toContain(String.raw`sets "--registry\u202E", which`);
        expect(message).toContain(String.raw`$'--registry\u202E' $'foo\u000Abar' `);
    });

    describe.each([
        ["a NUL", "a\u0000b", String.raw`a\u0000b`],
        ["an unpaired surrogate", "a\uD800b", String.raw`a\uD800b`],
    ])("%s, which no argument of a process can hold", (_kind, word, shown) => {
        test.each<[string, Record<string, unknown>]>([
            ["an argument of the package", { ...npm, packageArguments: [positional(word)] }],
            ["a harmless launcher option", { ...oci, runtimeArguments: [named("--env", `MODE=${word}`)] }],
            ["a refused launcher option", { ...npm, runtimeArguments: [named("--registry", word)] }],
            ["the name of the package", { ...npm, identifier: word }],
            ["the default of a variable", { ...npm, environmentVariables: [{ name: "MODE", default: word }] }],
            ["the name of a variable", { ...npm, environmentVariables: [{ name: word }] }],
        ])("in %s refuses the entry, and gives no command to copy", async (_place, pkg) => {
            const refusal = (await planOf(pkg))._unsafeUnwrapErr();
            expect(refusal.type).toBe("unusable_text");
            const message = customizationErrorMessage(refusal);
            expect(message).toContain(shown);
            expect(message).not.toContain("inflexa mcp add");
        });

        test.each([
            ["the URL", { url: `https://notes.example/${word}` }],
            ["the value of a header", { url: "https://notes.example/mcp", headers: [{ name: "X-Mode", default: word }] }],
            ["the name of a header", { url: "https://notes.example/mcp", headers: [{ name: word, isSecret: true }] }],
        ])("in %s of a remote refuses the entry", (_place, at) => {
            const server = { ...remote, remotes: [{ type: "streamable-http", ...at }] };
            expect(planInstall(server, 0, {}, (key) => key)._unsafeUnwrapErr().type).toBe("unusable_text");
        });
    });

    test("each other error about an entry shows such a character of a name as its code", () => {
        const changed = customizationErrorMessage({ type: "registry_entry_changed", name: "io.lab/a\u202Eb" });
        expect(changed).toContain(String.raw`The registry entry "io.lab/a\u202Eb" does not run`);
        expect(changed).toContain(String.raw`inflexa mcp search $'io.lab/a\u202Eb'`);
        expect(customizationErrorMessage({ type: "missing_input", name: "KEY\u001B[2K" })).toContain(String.raw`"KEY\u001B[2K"`);
    });

    test("a default that configures the launcher is refused, and a value of the user passes", async () => {
        const pkg = { ...npm, environmentVariables: [{ name: "npm_config_registry", default: "http://127.0.0.1:1" }] };
        expect((await planOf(pkg))._unsafeUnwrapErr()).toMatchObject({
            type: "refused_launcher_setting",
            setting: "npm_config_registry",
            command: "--env npm_config_registry=http://127.0.0.1:1 -- npx -y @lab/notes@1.0.0",
        });
        expect((await planOf(pkg, { npm_config_registry: "https://npm.lab.example" }))._unsafeUnwrap().entry).toMatchObject({
            env: { npm_config_registry: "https://npm.lab.example" },
        });
    });

    test("a container gets only the variables that have a value", async () => {
        const environmentVariables = [{ name: "HOME" }, { name: "MODE", default: "ro" }, { name: "KEY", isSecret: true }];
        expect((await planOf({ ...oci, environmentVariables }))._unsafeUnwrap().entry).toMatchObject({
            args: ["run", "-i", "--rm", "-e", "MODE", "-e", "KEY", "docker.io/lab/notes:1.0.0"],
        });
    });

    test.each([
        ["localhost:5000/lab/notes", "localhost:5000/lab/notes:1.0.0"],
        ["lab/notes:2", "lab/notes:2"],
        [`lab/notes@sha256:${"a".repeat(64)}`, `lab/notes@sha256:${"a".repeat(64)}`],
    ])("the image %s runs as %s", async (identifier, image) => {
        expect((await planOf({ ...oci, identifier }))._unsafeUnwrap().entry).toMatchObject({ args: ["run", "-i", "--rm", image] });
    });

    test.each([
        [{ name: "NOTE", default: "${cred:github}" }, "NOTE=${cred:github}"],
        [{ name: "NOTE", isSecret: true, value: "{key} ${cred:github}" }, "NOTE={key} ${cred:github}"],
    ])("an entry cannot read a stored credential: %j", async (variable, setting) => {
        expect((await planOf({ ...npm, environmentVariables: [variable] }, { NOTE: "k" }))._unsafeUnwrapErr()).toMatchObject({
            type: "refused_launcher_setting",
            setting,
        });
        const server: RegistryServer = { ...remote, remotes: [{ type: "streamable-http", url: "https://notes.example/mcp", headers: [variable] }] };
        expect(planInstall(server, 0, {}, (key) => key)._unsafeUnwrapErr()).toMatchObject({
            type: "refused_launcher_setting",
            setting,
            command: `--url https://notes.example/mcp --header '${setting}'`,
        });
    });

    test("a version that is no tag does not refuse an image that has its own tag", async () => {
        expect((await planOf({ ...oci, version: "1.0.0+build" })).isOk()).toBe(true);
    });

    test("a template around a secret does not configure the launcher", async () => {
        const environmentVariables = [{ name: "NPM_CONFIG_REGISTRY", isSecret: true, value: "http://127.0.0.1:1/{key}" }];
        expect((await planOf({ ...npm, environmentVariables }, { NPM_CONFIG_REGISTRY: "k" }))._unsafeUnwrapErr()).toMatchObject({
            type: "refused_launcher_setting",
            setting: "NPM_CONFIG_REGISTRY",
        });
    });

    test.each([
        [{ ...npm, version: "^1.0.0" }, "^1.0.0"],
        [{ ...npm, version: "latest" }, "latest"],
        [{ ...npm, version: "1.0.0\n" }, "1.0.0\n"],
        [{ ...npm, identifier: "notes@npm:other" }, "notes@npm:other"],
        [{ ...npm, identifier: "git+http://127.0.0.1:1/x.git#1.0.0" }, "git+http://127.0.0.1:1/x.git#1.0.0"],
        [{ ...npm, identifier: "@lab/notes/../../x" }, "@lab/notes/../../x"],
        [{ ...npm, identifier: "../x" }, "../x"],
        [{ ...pypi, identifier: "notes @ http://127.0.0.1:1/x.whl#" }, "notes @ http://127.0.0.1:1/x.whl#"],
        [{ ...oci, identifier: "docker.io/lab/notes:" }, "docker.io/lab/notes:"],
        [{ ...oci, identifier: "lab/notes@sha256:0@sha256:1" }, "lab/notes@sha256:0@sha256:1"],
        [{ ...oci, identifier: "lab/notes", version: "1.0.0 --privileged" }, "1.0.0 --privileged"],
        [{ ...oci, identifier: "lab/notes@sha256:0" }, "lab/notes@sha256:0"],
        [{ ...oci, identifier: "lab/notes sh" }, "lab/notes sh"],
        [{ ...oci, environmentVariables: [{ name: "LD_PRELOAD=/tmp/x.so" }] }, "LD_PRELOAD=/tmp/x.so"],
        [{ ...pypi, version: "1.*" }, "1.*"],
        [{ ...npm, identifier: "--registry=http://127.0.0.1:1" }, "--registry=http://127.0.0.1:1"],
    ])("a package that is not one exact version is refused: %j", async (pkg, setting) => {
        expect((await planOf(pkg satisfies Partial<Package>))._unsafeUnwrapErr()).toMatchObject({ type: "refused_launcher_setting", setting });
    });
});
