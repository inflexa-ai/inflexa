import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { errAsync, okAsync, type ResultAsync } from "neverthrow";

import type { DbError } from "../../../lib/db-result.js";
import { computeSha256 } from "../../../lib/fs-helpers.js";
import { callKeyOf } from "../../../provenance/event-id.js";
import type { ActSession, SessionProvenanceEvent } from "../../../provenance/seam.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import type { ReportSnapshot } from "../../../report-model/reference-resolver.js";
import type { AppendDerivationOutcome, DerivationRecord } from "../../../state/report-session-state.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { reportSessionDerivedDir } from "../../../workspace/paths.js";
import type { SessionFileWrite, SyncSessionFile } from "../../../workspace/session-files.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolCallRecord, type Tool, type ToolContext } from "../../define-tool.js";
import type { ReportSessionStateGateway, SessionStateLoad } from "../../report-authoring/authoring-tools.js";
import { createRunScriptTool, type RunScriptOutput } from "../../script/run-script.js";
import { createReportScriptTools } from "../script-tools.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";

const ANALYSIS = "analysis-001";
const THREAD = "thread-r1";
const PINNED = "runs/r1/s1/output/de.csv";
const TABLE = "group,n\na,3\nb,5\na,2\n";

let root: string;
let records: DerivationRecord[];
let events: SessionProvenanceEvent[];
let sessions: ActSession[];
let snapshot: ReportSnapshot;

function gateway(): ReportSessionStateGateway {
    return {
        load(): Promise<SessionStateLoad> {
            const artifacts = { ...snapshot.artifacts };
            for (const record of records) artifacts[record.outputPath] = { hash: record.outputHash };
            return Promise.resolve({
                outcome: "found",
                state: { document: { title: "", sections: [] }, snapshot: { ...snapshot, artifacts } },
                analysisId: ANALYSIS,
                token: { title: "", sections: [] },
                seenCharts: {},
                renderedHash: null,
                derivations: structuredClone(records),
            });
        },
        persist: () => Promise.resolve({ outcome: "persisted" }),
        saveRenderedView: () => Promise.resolve({ outcome: "stamped" }),
        stampSeenChart: () => Promise.resolve({ outcome: "stamped" }),
    };
}

function tools(syncSessionFile?: SyncSessionFile, append?: () => ResultAsync<AppendDerivationOutcome, DbError>): Tool[] {
    const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(root);
    return createReportScriptTools({
        gateway: gateway(),
        workspaceFs: createWorkspaceFilesystem(diskReads({ resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW), resolveWorkspaceRoot })),
        resolveWorkspaceRoot,
        derivations: {
            appendDerivation(_threadId: string, record: DerivationRecord): ResultAsync<AppendDerivationOutcome, DbError> {
                if (append !== undefined) return append();
                if (records.some((held) => held.outputPath === record.outputPath)) return okAsync("duplicate");
                records.push(record);
                return okAsync("appended");
            },
        },
        provenance: {
            emitSessionEvent: (event, session) => {
                events.push(event);
                sessions.push(session);
            },
        },
        syncSessionFile,
    });
}

function ctx(invocationId = "toolu_1"): ToolContext {
    return {
        ...makeToolContext().ctx,
        invocationId,
        turn: { turnId: "turn-1", atMs: 0 },
        session: makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: THREAD } }),
    };
}

async function run(code: string, invocationId?: string): Promise<RunScriptOutput> {
    return (await createRunScriptTool(tools()).execute({ description: "A script.", code }, ctx(invocationId)))._unsafeUnwrap();
}

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "report-scripts-"));
    mkdirSync(join(root, "runs/r1/s1/output"), { recursive: true });
    writeFileSync(join(root, PINNED), TABLE);
    snapshot = { artifacts: { [PINNED]: { hash: computeSha256(Buffer.from(TABLE)) } } };
    records = [];
    events = [];
    sessions = [];
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

const derive = `
    const table = await tools.read_table({ path: "${PINNED}" });
    const sums = {};
    for (const row of table.rows) sums[row.group] = (sums[row.group] ?? 0) + row.n;
    const rows = Object.entries(sums).map(([group, n]) => ({ group, n }));
    return await tools.write_derived({ name: "by_group.csv", rows, inputs: ["${PINNED}"] });
`;

describe("the script tools of a report session", () => {
    test("a script derives a table with no container, pins it with its inputs and its code, and emits the derivation", async () => {
        const result = await run(derive);

        const outputPath = `${reportSessionDerivedDir(THREAD)}/by_group.csv`;
        expect(result).toMatchObject({ ok: true, value: { path: outputPath, columns: ["group", "n"] } });
        expect(readFileSync(join(root, outputPath), "utf8")).toBe("group,n\na,5\nb,5\n");
        expect(records).toMatchObject([
            {
                outputPath,
                sources: [{ path: PINNED, hash: computeSha256(Buffer.from(TABLE)) }],
                script: derive,
                scriptHash: computeSha256(Buffer.from(derive)),
                callKey: callKeyOf({ turnId: "turn-1", callId: "toolu_1:2" }),
            },
        ]);
        expect(events).toMatchObject([{ type: "run-derivation", threadId: THREAD, outputPath }]);
        expect(sessions).toEqual([ctx().session]);
    });

    test("a rerun of the call gives its record back, and lands no second record", async () => {
        await run(derive);
        const again = await run(derive);

        expect(again).toMatchObject({ ok: true, value: { path: `${reportSessionDerivedDir(THREAD)}/by_group.csv` } });
        expect(records).toHaveLength(1);
        expect(events).toHaveLength(2);
    });

    test("a rerun of the call gives the notice of the table again, because the notice of the first call can be lost", async () => {
        await run(derive);
        const notices: SessionFileWrite[] = [];
        const sync: SyncSessionFile = (write) => {
            notices.push(write);
            return okAsync(undefined);
        };

        const again = (await createRunScriptTool(tools(sync)).execute({ description: "A script.", code: derive }, ctx()))._unsafeUnwrap();

        const outputPath = `${reportSessionDerivedDir(THREAD)}/by_group.csv`;
        expect(again).toMatchObject({ ok: true, value: { path: outputPath } });
        expect(notices).toMatchObject([
            { owner: { kind: "thread", threadId: THREAD }, path: outputPath, hash: records[0]?.outputHash, size: Buffer.byteLength("group,n\na,5\nb,5\n") },
        ]);
    });

    test("a rerun of the call whose rows differ from the record gives no notice, because the file holds the recorded bytes", async () => {
        await run(derive);
        const notices: SessionFileWrite[] = [];
        const sync: SyncSessionFile = (write) => {
            notices.push(write);
            return okAsync(undefined);
        };
        const other = `await tools.read_table({ path: "${PINNED}" }); return await tools.write_derived({ name: "by_group.csv", rows: [{ group: "c", n: 1 }], inputs: ["${PINNED}"] });`;

        const again = (await createRunScriptTool(tools(sync)).execute({ description: "A script.", code: other }, ctx()))._unsafeUnwrap();

        expect(again).toMatchObject({ ok: true, value: { path: `${reportSessionDerivedDir(THREAD)}/by_group.csv` } });
        expect(notices).toEqual([]);
    });

    test("a rerun of the call whose rows differ names the recorded file with its own size", async () => {
        await run(derive);
        const [recorded] = records;
        const write = tools().find(({ id }) => id === "write_derived");
        const input = { name: "by_group.csv", rows: [{ group: "a longer name", n: 1 }], inputs: [PINNED] };

        const again = (await write?.execute(input, { ...ctx("toolu_1:2"), script: { code: derive, description: "A script." } }))?._unsafeUnwrap();

        const writes = [{ path: recorded?.outputPath, hash: recorded?.outputHash, size: Buffer.byteLength("group,n\na,5\nb,5\n") }];
        expect(readToolCallRecord(again)).toEqual({ writes });
    });

    test.each<[string, () => ResultAsync<AppendDerivationOutcome, DbError>]>([
        ["another turn recorded the path first", () => okAsync("duplicate")],
        ["the session has no state", () => okAsync("absent")],
        ["the database is away", () => errAsync({ type: "mutation_failed", op: "test.append", cause: new Error("away") })],
    ])("a call that fails after its table landed says the table that it wrote: %s", async (_why, append) => {
        const write = tools(undefined, append).find(({ id }) => id === "write_derived");
        const input = { name: "x.csv", rows: [{ a: 1 }], inputs: [PINNED] };

        if (write === undefined) throw new Error("no write_derived");
        const refusal = (await write.execute(input, { ...ctx(), script: { code: derive, description: "A script." } }))._unsafeUnwrapErr();

        const path = `${reportSessionDerivedDir(THREAD)}/x.csv`;
        const bytes = readFileSync(join(root, path));
        expect(readToolCallRecord(refusal)).toEqual({ writes: [{ path, hash: computeSha256(bytes), size: bytes.length }] });
    });

    test("read_table says the pinned file that it read, also when it does not have the column", async () => {
        const read = tools().find(({ id }) => id === "read_table");
        if (read === undefined) throw new Error("no read_table");
        const table = await read.execute({ path: PINNED }, ctx());
        const refusal = await read.execute({ path: PINNED, columns: ["pvalue"] }, ctx());
        const absent = await read.execute({ path: "runs/r1/s1/output/other.csv" }, ctx());

        const reads = [{ path: PINNED, read: { size: TABLE.length, part: { digest: computeSha256(Buffer.from(TABLE)) } } }];
        expect(readToolCallRecord(table._unsafeUnwrap())).toMatchObject({ reads });
        expect(readToolCallRecord(refusal._unsafeUnwrapErr())).toMatchObject({ reads });
        expect(readToolCallRecord(absent._unsafeUnwrapErr())).toBeUndefined();
    });

    test("the record keeps the description of the call as the name of the script", async () => {
        (await createRunScriptTool(tools()).execute({ description: "Counts by group", code: derive }, ctx()))._unsafeUnwrap();
        expect(records.map(({ scriptName }) => scriptName)).toEqual(["Counts by group"]);
    });

    test("a name that the session holds is refused for a different call", async () => {
        await run(derive);

        const second = await run(derive, "toolu_2");

        expect(second.ok).toBe(false);
        expect(second.error).toContain("already holds");
    });

    test("read_table refuses a table that is not pinned, and a pinned table whose bytes changed", async () => {
        writeFileSync(join(root, "runs/r1/s1/output/other.csv"), "a\n1\n");
        const unpinned = await run(`return await tools.read_table({ path: "runs/r1/s1/output/other.csv" });`);
        writeFileSync(join(root, PINNED), "group,n\na,9\n");
        const changed = await run(`return await tools.read_table({ path: "${PINNED}" });`);

        expect(unpinned.error).toContain("holds no artifact at runs/r1/s1/output/other.csv");
        expect(changed.error).toContain("changed after the session pinned it");
    });

    test("write_derived gives a name with no extension the .csv format, and a second table of the name is refused", async () => {
        const write = (name: string): string => `return await tools.write_derived({ name: "${name}", rows: [{ a: 1 }], inputs: ["${PINNED}"] });`;
        const path = `${reportSessionDerivedDir(THREAD)}/headline_summary.csv`;

        expect(await run(write("headline_summary"))).toMatchObject({ ok: true, value: { path } });
        expect(readFileSync(join(root, path), "utf8")).toBe("a\n1\n");
        expect((await run(write("headline_summary.csv"), "call-2")).error).toContain(`already holds ${path}`);
    });

    test("write_derived refuses an input that is not pinned, and a call from outside a script", async () => {
        const input = await run(`return await tools.write_derived({ name: "x.csv", rows: [{ a: 1 }], inputs: ["runs/none.csv"] });`);
        const direct = await tools()[1]?.execute({ name: "x.csv", rows: [{ a: 1 }], inputs: [PINNED] }, ctx());

        expect(input.error).toContain("holds no artifact at runs/none.csv");
        expect(direct?._unsafeUnwrapErr().error).toBe("write_derived runs inside a script only");
    });
});
