import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { createCleanupRegistry } from "../pg_lifecycle.ts";
import { parseCliArgs, parseDoneLine, spawnWorkerProcess, writeReportFile } from "../run.ts";

describe("run.ts CLI helpers and stream isolation (rules R10, R12)", () => {
    test("parseCliArgs parses --pg-url, --json, --md (both space and = forms) and falls back to env", () => {
        const fromFlags = parseCliArgs(["--pg-url=postgres://127.0.0.1:5432/postgres", "--json", "out.json", "--md=out.md"], undefined)._unsafeUnwrap();
        expect(fromFlags).toEqual({
            pgUrl: "postgres://127.0.0.1:5432/postgres",
            jsonOut: "out.json",
            mdOut: "out.md",
            help: false,
        });

        const fromEnv = parseCliArgs([], "postgres://127.0.0.1:5432/from_env")._unsafeUnwrap();
        expect(fromEnv.pgUrl).toBe("postgres://127.0.0.1:5432/from_env");

        expect(parseCliArgs(["-h"], undefined)._unsafeUnwrap().help).toBe(true);
    });

    test("parseCliArgs rejects unknown flags, positional arguments, and missing flag values with specific errors", () => {
        expect(parseCliArgs(["--unknown"], undefined)._unsafeUnwrapErr()).toContain("Unknown option '--unknown'");
        expect(parseCliArgs(["positional"], undefined)._unsafeUnwrapErr()).toContain("Unexpected argument 'positional'");
        expect(parseCliArgs(["--json"], undefined)._unsafeUnwrapErr()).toContain("Option '--json <value>' argument missing");
        expect(parseCliArgs(["--md", "--help"], undefined)._unsafeUnwrapErr()).toContain("Option '--md' argument is ambiguous");
        expect(parseCliArgs(["--md="], undefined)._unsafeUnwrapErr()).toContain("missing value for --md");
    });

    test("parseDoneLine reads the last matching JSON event and ignores missing or non-JSON lines", () => {
        const dir = mkdtempSync(join(tmpdir(), "inflexa-run-test-"));
        try {
            const schema = z.object({ event: z.literal("done"), status: z.string() });
            expect(parseDoneLine(join(dir, "missing.stdout.log"), schema)).toBeNull();

            const logPath = join(dir, "worker.stdout.log");
            writeFileSync(logPath, 'noise\n{"event":"triggered"}\n{"event":"done","status":"completed"}\ntrailing text\n', "utf8");
            expect(parseDoneLine(logPath, schema)).toEqual({ event: "done", status: "completed" });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("spawnWorkerProcess isolates stdout and stderr into distinct files so stderr never overwrites stdout JSON events (rule R12)", async () => {
        const registry = createCleanupRegistry();
        const home = registry.createTempHome("stream_iso");
        const scriptPath = join(home, "emit.ts");
        writeFileSync(
            scriptPath,
            'const cfg = await Bun.stdin.text();\nconsole.log(JSON.stringify({ event: "done", echo: cfg.trim() }));\nconsole.error("STDERR_OVERWRITE_PROBE");\n',
            "utf8",
        );
        try {
            const spawned = spawnWorkerProcess(registry, scriptPath, home, "probe", "secret-via-stdin", {}, 5_000);
            const waited = await spawned.watchdog.awaitExit();
            expect(waited.exitCode).toBe(0);
            expect(waited.timedOut).toBe(false);
            const schema = z.object({ event: z.literal("done"), echo: z.string() });
            expect(parseDoneLine(spawned.stdoutPath, schema)).toEqual({ event: "done", echo: "secret-via-stdin" });
            expect(readFileSync(spawned.stderrPath, "utf8")).toContain("STDERR_OVERWRITE_PROBE");
        } finally {
            await registry.teardown();
        }
    });

    test("writeReportFile creates parent directories and writes --json/--md report artifacts", () => {
        const dir = mkdtempSync(join(tmpdir(), "inflexa-report-out-"));
        try {
            const outPath = join(dir, "nested", "summary.md");
            writeReportFile(outPath, "# Summary\n");
            expect(readFileSync(outPath, "utf8")).toBe("# Summary\n");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
