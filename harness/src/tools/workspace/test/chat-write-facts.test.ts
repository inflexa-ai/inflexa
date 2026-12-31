/** The entry of each file that a chat writes: what the log keeps, also after a crash, after a stop, and from a script. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { errAsync, ok, okAsync, ResultAsync } from "neverthrow";
import type { Pool } from "pg";
import { z } from "zod";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import { asKept, keepingRecorder, keptFacts } from "../../../__tests__/setup/prov-facts.js";
import { computeSha256 } from "../../../lib/fs-helpers.js";
import { callKeyOf } from "../../../provenance/event-id.js";
import type { ProvFact } from "../../../provenance/event-map.js";
import type { ProvFactKeeper } from "../../../provenance/recorder.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { createEditIntentStore } from "../../../state/edit-intents.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { conversationSessionDir } from "../../../workspace/paths.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import type { SyncSessionFile } from "../../../workspace/session-files.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { defineTool, type ToolContext } from "../../define-tool.js";
import { createRunScriptTool } from "../../script/run-script.js";
import { createScriptScratch } from "../../script/scratch.js";
import { createEditFileTool } from "../edit-file.js";
import { createSessionWorkspaceMutator } from "../mutator.js";
import { createWriteFileTool } from "../write-file.js";

const ANALYSIS = "aaaaaaaa-0000-4000-8000-000000000001";
const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: "t-1" } });

let pool: Pool;
let drop: () => Promise<void>;
let root: string;
let recorder: ProvFactKeeper;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("chat-write-facts"));
    root = mkdtempSync(join(tmpdir(), "chat-write-facts-"));
    recorder = keepingRecorder(pool);
    noticed = [];
});
afterEach(async () => {
    rmSync(root, { recursive: true, force: true });
    await drop();
});

/** The database is away until the process stops, thus the fact of the act is not kept. */
const stopped: ProvFactKeeper["record"] = () => errAsync({ type: "mutation_failed", op: "test.record", cause: new Error("the harness stopped") });
const notKept = { value: { op: "test.record" } };

let landed = Promise.withResolvers<undefined>();
/** Lets a script end after its write landed and before the fact of the write is kept. */
const untilWriteLanded = defineTool({
    id: "until_write_landed",
    description: "Wait for the write.",
    inputSchema: z.object({}),
    concurrent: true,
    view: "none",
    describeCall: "none",
    execute: async () => {
        await landed.promise;
        return ok({});
    },
});

/** The files whose notice the host got. */
let noticed: string[] = [];

function toolsOf(record: ProvFactKeeper["record"] = (facts) => recorder.record(facts)) {
    const resolveWorkspaceRoot = () => Promise.resolve(root);
    const syncSessionFile: SyncSessionFile = ({ path, content }) => {
        noticed.push(`${path}: ${Buffer.from(content).toString()}`);
        return okAsync(undefined);
    };
    const mutator = createSessionWorkspaceMutator({ resolveWorkspaceRoot, provRecorder: { record }, syncSessionFile });
    const scratch = createScriptScratch({ resolveWorkspaceRoot, sessionDir: conversationSessionDir, provRecorder: { record } });
    const workspaceFilesystem = createWorkspaceFilesystem(diskReads({ resolveWorkspaceRoot, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }));
    const write = createWriteFileTool({ mutator });
    const edit = createEditFileTool({ mutator, workspaceFilesystem, intents: createEditIntentStore(pool), stepKey: () => "turn-1:4" });
    return { write, edit, script: createRunScriptTool([write, untilWriteLanded], {}, { scratch }) };
}

function callOf(invocationId = "c1", turnId = "turn-1", signal?: AbortSignal): ToolContext {
    return { ...makeToolContext(signal).ctx, invocationId, session, turn: { turnId, atMs: 7 } };
}

function written(tool: "write_file" | "edit_file", path: string, content: string, { invocationId, turn } = callOf()): ProvFact {
    const hash = computeSha256(Buffer.from(content));
    return {
        type: "turn_file_written",
        analysisId: ANALYSIS,
        threadId: "t-1",
        turnId: turn?.turnId ?? "",
        runId: null,
        callId: invocationId,
        atMs: 7,
        userId: session.identity.user,
        model: "test-model",
        tool,
        file: { path, hash, size: content.length, identity: { analysisId: ANALYSIS, version: hash } },
    };
}

/** The gap of a call of the turn. */
function gapOf(callId: string): Awaited<ReturnType<typeof keptFacts>>[number] {
    return { eventId: `call:${callKeyOf({ turnId: "turn-1", callId })}/interrupted`, gap: "interrupted", delta: null };
}

const editToTwo = { path: "notes.md", old_string: "one", new_string: "two", replace_all: false, regex: false };

describe("a write of a chat", () => {
    it("is one entry with the turn, the call, the person, and the model", async () => {
        const { write, edit } = toolsOf();
        (await write.execute({ path: "notes.md", content: "one" }, callOf("c1")))._unsafeUnwrap();
        (await edit.execute(editToTwo, callOf("c2")))._unsafeUnwrap();

        const expected = [written("write_file", "notes.md", "one", callOf("c1")), written("edit_file", "notes.md", "two", callOf("c2"))];
        expect(await keptFacts(pool, ANALYSIS)).toEqual(asKept(expected));
    });

    it("of one call id in two turns is two entries (scenario: One call id in two turns of a chat)", async () => {
        const { write } = toolsOf();
        for (const turnId of ["turn-1", "turn-2"]) (await write.execute({ path: "notes.md", content: "one" }, callOf("c1", turnId)))._unsafeUnwrap();

        const expected = ["turn-1", "turn-2"].map((turnId) => written("write_file", "notes.md", "one", callOf("c1", turnId)));
        expect(await keptFacts(pool, ANALYSIS)).toEqual(asKept(expected));
    });

    it("that lands nothing is no entry", async () => {
        const { write, edit } = toolsOf();
        writeFileSync(join(root, "notes.md"), "three");
        expect((await write.execute({ path: "runs/r1/x.csv", content: "x" }, callOf("c1")))._unsafeUnwrap().status).toBe("read_only");
        expect((await write.execute({ path: "../x.csv", content: "x" }, callOf("c2")))._unsafeUnwrap().status).toBe("out_of_scope");
        expect((await edit.execute(editToTwo, callOf("c3")))._unsafeUnwrap().status).toBe("not_found");
        expect(await keptFacts(pool, ANALYSIS)).toEqual([]);
    });
});

describe("a crash after a write and before its fact", () => {
    it("gives the entry one time, for a new file and for an edit (scenario: A crash after a write)", async () => {
        const before = toolsOf(stopped);
        const after = toolsOf();
        const twice = Array.from({ length: 2 }, () => "notes.md: two");
        await expect(before.write.execute({ path: "notes.md", content: "one" }, callOf("c1"))).rejects.toMatchObject(notKept);
        (await after.write.execute({ path: "notes.md", content: "one" }, callOf("c1")))._unsafeUnwrap();
        await expect(before.edit.execute(editToTwo, callOf("c2"))).rejects.toMatchObject(notKept);
        for (let run = 0; run < 2; run++) {
            expect((await after.edit.execute(editToTwo, callOf("c2")))._unsafeUnwrap()).toMatchObject({ status: "ok", replacements: 1 });
        }

        expect(readFileSync(join(root, "notes.md"), "utf8")).toBe("two");
        expect(noticed).toEqual(["notes.md: one", ...twice]);
        const expected = [written("write_file", "notes.md", "one", callOf("c1")), written("edit_file", "notes.md", "two", callOf("c2"))];
        expect(await keptFacts(pool, ANALYSIS)).toEqual(asKept(expected));
    });

    it("gives a gap for an edit when another writer changed the file (scenario: Another writer after a crash of an edit)", async () => {
        writeFileSync(join(root, "notes.md"), "one");
        await expect(toolsOf(stopped).edit.execute(editToTwo, callOf("c2"))).rejects.toMatchObject(notKept);
        writeFileSync(join(root, "notes.md"), "three");

        const again = await toolsOf().edit.execute(editToTwo, callOf("c2"));

        expect(again._unsafeUnwrapErr().error).toContain("changed after an earlier run of this edit");
        expect(readFileSync(join(root, "notes.md"), "utf8")).toBe("three");
        expect(await keptFacts(pool, ANALYSIS)).toEqual([gapOf("c2")]);
    });

    it("gives a gap for an edit when another writer removed the file", async () => {
        writeFileSync(join(root, "notes.md"), "one");
        await expect(toolsOf(stopped).edit.execute(editToTwo, callOf("c2"))).rejects.toMatchObject(notKept);
        rmSync(join(root, "notes.md"));

        const again = await toolsOf().edit.execute(editToTwo, callOf("c2"));

        expect(again._unsafeUnwrap()).toEqual({ status: "file_not_found", path: "notes.md" });
        expect(await keptFacts(pool, ANALYSIS)).toEqual([gapOf("c2")]);
    });

    it("gives a gap for an edit when another writer put a link out of the folder in the place of the file", async () => {
        writeFileSync(join(root, "notes.md"), "one");
        await expect(toolsOf(stopped).edit.execute(editToTwo, callOf("c2"))).rejects.toMatchObject(notKept);
        rmSync(join(root, "notes.md"));
        symlinkSync(tmpdir(), join(root, "notes.md"));

        const again = await toolsOf().edit.execute(editToTwo, callOf("c2"));

        expect(again._unsafeUnwrap()).toEqual({ status: "out_of_scope", path: "notes.md" });
        expect(await keptFacts(pool, ANALYSIS)).toEqual([gapOf("c2")]);
    });

    it("gives a gap for a script that runs again, because it can take another path", async () => {
        const code = 'await tools.write_file({ path: "a.csv", content: "a" }); return 1;';
        (await toolsOf(stopped).script.execute({ description: "Write a file.", code }, callOf("c1")))._unsafeUnwrap();
        expect(await keptFacts(pool, ANALYSIS)).toEqual([]);

        (await toolsOf().script.execute({ description: "Write a file.", code }, callOf("c1")))._unsafeUnwrap();
        (await toolsOf().script.execute({ description: "Write a file.", code }, callOf("c2")))._unsafeUnwrap();

        const kept = await keptFacts(pool, ANALYSIS);
        expect(kept.filter(({ gap }) => gap !== null)).toEqual([gapOf("c1")]);
        expect(kept).toHaveLength(3);
    });
});

describe("a write in a script", () => {
    it("has the turn of the script, and the script does not end before its fact (scenario: A script that ends before its write)", async () => {
        let isKept = false;
        const before = Date.now();
        landed = Promise.withResolvers();
        const slow: ProvFactKeeper["record"] = (facts) => {
            landed.resolve(undefined);
            return ResultAsync.fromSafePromise(sleep(500))
                .andThen(() => recorder.record(facts))
                .andTee(() => (isKept = true));
        };
        const code = 'tools.write_file({ path: "late.csv", content: "a" }).catch(() => undefined); await tools.until_write_landed({}); return 1;';

        const result = (await toolsOf(slow).script.execute({ description: "Write a file.", code }, callOf()))._unsafeUnwrap();

        expect({ ok: result.ok, isKept }).toEqual({ ok: true, isKept: true });
        const [fact] = await keptFacts(pool, ANALYSIS);
        expect(fact?.eventId).toBe(asKept([written("write_file", "late.csv", "a", callOf("c1:1"))])[0]?.eventId ?? "");
        const starts = z
            .string()
            .parse(JSON.stringify(fact?.delta))
            .split('"prov:startTime":"')
            .slice(1)
            .map((rest) => Date.parse(rest.split('"')[0] ?? ""));
        expect(starts.length).toBeGreaterThan(0);
        for (const start of starts) expect(start).toBeGreaterThanOrEqual(before);
    });

    it("keeps its entry when a stop cuts the script after it (scenario: A stop after a write)", async () => {
        const stop = new AbortController();
        const record: ProvFactKeeper["record"] = (facts) => recorder.record(facts).andTee(() => stop.abort());
        const code = 'await tools.write_file({ path: "cut.csv", content: "a" }); while (true) { await tools.write_file({ path: "more.csv", content: "a" }); }';

        await expect(toolsOf(record).script.execute({ description: "Write a file.", code }, callOf("c1", "turn-1", stop.signal))).rejects.toThrow();

        const [first] = await keptFacts(pool, ANALYSIS);
        expect(first?.eventId).toBe(asKept([written("write_file", "cut.csv", "a", callOf("c1:1"))])[0]?.eventId ?? "");
    });
});

it("a call with no turn lands no file on a host with a log, because the log could not name it", async () => {
    const call = toolsOf().write.execute({ path: "notes.md", content: "one" }, { ...callOf(), turn: undefined });
    await expect(call).rejects.toThrow("needs the turn of its loop");
    expect(existsSync(join(root, "notes.md"))).toBe(false);
});

it("on a host with no log, a call needs no turn", async () => {
    const mutator = createSessionWorkspaceMutator({ resolveWorkspaceRoot: () => Promise.resolve(root) });
    const { ctx } = makeToolContext();
    const result = await createWriteFileTool({ mutator }).execute({ path: "notes.md", content: "one" }, { ...ctx, session });
    expect(result._unsafeUnwrap()).toMatchObject({ status: "ok", bytesWritten: 3 });
});
