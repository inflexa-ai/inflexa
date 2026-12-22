import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";

import { fakeClient, type FakeResponse } from "../../../test_support/fake_client.ts";
import { reportSummary, threadListOf } from "../../../test_support/threads.ts";
import { reportExport } from "../reports.ts";

const ANALYSIS = { id: "a1", name: "liver" } as const;
const ONE = reportSummary({ id: "r-1", title: "Response to the treatment" });
const TWO = reportSummary({ id: "r-2", title: "Batch effects" });

const wrote: FakeResponse = { status: 200, body: { path: "/w/report.html", current: true } };

let logged: Mock<typeof console.log>;
let errors: Mock<typeof console.error>;
let exit: Mock<typeof process.exit>;

beforeEach(() => {
    logged = spyOn(console, "log").mockImplementation(() => undefined);
    errors = spyOn(console, "error").mockImplementation(() => undefined);
    exit = spyOn(process, "exit").mockImplementation((code) => {
        throw new Error(`exit ${String(code)}`);
    });
});

afterEach(() => {
    logged.mockRestore();
    errors.mockRestore();
    exit.mockRestore();
});

function text(mock: Mock<typeof console.log>): string {
    return mock.mock.calls.map((call) => call.join(" ")).join("\n");
}

/** A server that holds `reports` and gives `exported` for an export. */
function serverWith(reports: readonly (typeof ONE)[], exported: FakeResponse = wrote) {
    return fakeClient((req) => (req.method === "GET" ? { status: 200, body: threadListOf([...reports]) } : exported));
}

describe("inflexa report export", () => {
    test("with one report, the command exports it as HTML and prints the path", async () => {
        const server = serverWith([ONE]);
        await reportExport(ANALYSIS, {}, server.opts);
        expect(server.requests.at(-1)).toEqual({ method: "POST", path: "/api/v1/analyses/a1/report-sessions/r-1/export", body: { format: "html" } });
        expect(text(logged)).toBe("Wrote the report to /w/report.html");
    });

    test("--report, --format, and a relative --output go to the server with an absolute path", async () => {
        const server = serverWith([ONE, TWO]);
        await reportExport(ANALYSIS, { report: "r-2", format: "DOCX", output: "for-pi.docx" }, server.opts);
        expect(server.requests).toEqual([
            {
                method: "POST",
                path: "/api/v1/analyses/a1/report-sessions/r-2/export",
                body: { format: "docx", output: `${process.cwd()}/for-pi.docx` },
            },
        ]);
    });

    test("with more than one report and no --report, the command names each report and exports none", async () => {
        const server = serverWith([ONE, TWO]);
        await expect(reportExport(ANALYSIS, {}, server.opts)).rejects.toThrow("exit 1");
        expect(text(errors)).toContain("r-1  Response to the treatment");
        expect(text(errors)).toContain("r-2  Batch effects");
        expect(server.requests.map((r) => r.method)).toEqual(["GET"]);
    });

    test("an analysis with no report, and a format that no report has, stop with a sentence", async () => {
        await expect(reportExport(ANALYSIS, {}, serverWith([]).opts)).rejects.toThrow("exit 1");
        expect(text(errors)).toContain('"liver" has no report');
        await expect(reportExport(ANALYSIS, { format: "pdf" }, serverWith([ONE]).opts)).rejects.toThrow("exit 1");
        expect(text(errors)).toContain('Unknown format "pdf"');
    });

    test("--draft exports the draft, and a draft that changed after its last finished form says so", async () => {
        const server = serverWith([ONE], { status: 200, body: { path: "/w/report.html", current: false } });
        await reportExport(ANALYSIS, { draft: true }, server.opts);
        expect(server.requests.at(-1)?.body).toEqual({ format: "html", draft: true });
        expect(text(logged)).toContain("The agent changed the report after this draft");
    });
});
