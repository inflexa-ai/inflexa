import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Install the global runtime extensions (JSON.parseWith, Promise.sleep, …) the way the app does at
// startup (src/index.ts), so any module under test that calls them (e.g. anchor/marker.ts →
// JSON.parseWith) works without each test file re-importing the loader.
import "../extensions/index.ts";
import { ownStackVars } from "./own_stack.ts";

// Registered as a bun:test preload (bunfig.toml [test].preload), so this runs BEFORE any test
// module — and therefore before the first import of ../lib/env.ts, which Object.freezes its
// XDG-derived paths at import time. Redirecting XDG_DATA_HOME/XDG_CONFIG_HOME here is the only way
// to give integration tests an isolated SQLite DB + config dir instead of the developer's real
// home. env.ts reads XDG on macOS and Linux, and LOCALAPPDATA and APPDATA on win32.
const sandbox = mkdtempSync(join(tmpdir(), "inflexa-test-"));
process.env.XDG_DATA_HOME = join(sandbox, "data");
process.env.XDG_CONFIG_HOME = join(sandbox, "config");
process.env.LOCALAPPDATA = join(sandbox, "data");
process.env.APPDATA = join(sandbox, "config");
// The data root variable wins over XDG_DATA_HOME (lib/env.ts), thus a value from the shell of the developer would
// point each data path back at a real root.
delete process.env.INFLEXA_DATA_DIR;
// The stacks of the developer have the default names and ports. Each test process has its own, and a child inherits them. Set
// values also win over the `cli/.env` of a clone, which Bun loads again for a child.
Object.assign(process.env, ownStackVars());
// A production build ignores the variables above and has the stack of the person.
process.env.INFLEXA_BUILD_CHANNEL = "development";

// The destructive-reset authorization for src/test_support/db.ts's resetDb(). It stamps the sandbox
// root so resetDb can prove env.dbPath lives INSIDE it before rmSync'ing the DB + WAL sidecars. XDG
// redirection alone is too ambiguous to gate on — a developer may legitimately export XDG_DATA_HOME
// for their own reasons; only this marker, set here beside the redirect, means "this process's paths
// were sandboxed by the test preload". Its absence is the signal that the preload never ran (e.g.
// `bun test` from the repo root, which skips cli/bunfig.toml) and the reset must refuse.
process.env.INFLEXA_TEST_SANDBOX = sandbox;

// A test never starts a real server. Under this override a client only connects (`env.serverAutoStart`), thus an
// `instance` command that a test runs with no server fails at its check, and does not spawn a server that binds
// the dev port and boots the containers. A test server (test_support/server.ts) sets its own file for its child.
process.env.INFLEXA_SERVER_FILE = join(sandbox, "data", "inflexa", "server.test.json");

// A best-effort reap of the sandbox (the temp DB plus its -wal/-shm sidecars) that does NOT actually
// clean up: bun:test tears its process down without running exit listeners, so this handler never
// fires and the sandbox outlives the run — only the OS tmpdir sweep ever reclaims it. The cost is
// bounded, because a preload is evaluated once per process: a run leaks exactly one `inflexa-test-*`
// directory, whether it covers a single file or the whole suite (measured both ways). It stays
// registered because bun:test offers no teardown hook to move it to, the registration costs nothing,
// and it starts reaping for real the day Bun runs exit listeners here.
process.on("exit", () => {
    try {
        rmSync(sandbox, { recursive: true, force: true });
    } catch {
        // best effort — the OS reaps tmpdir anyway
    }
});
