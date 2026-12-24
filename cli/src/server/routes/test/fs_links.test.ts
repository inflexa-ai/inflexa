import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { db } from "../../../db/primary.ts";
import { insertAnchor, setDownloadDir } from "../../../db/primary_mutation.ts";
import { asStr256 } from "../../../lib/types.ts";
import { invalidateWorkspaceRoot, workspaceRootForAnalysisId } from "../../../modules/analysis/output.ts";
import { writeMarker } from "../../../modules/anchor/marker.ts";
import { attachTestSource, freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { errorBody } from "../../../test_support/response_body.ts";
import { idleBoot } from "../../../test_support/server.ts";
import { DEFAULT_FS_ROUTE_OPTS, fsRoutes } from "../fs.ts";

const CSV = "a,b\n1,2\n";
const app = fsRoutes(idleBoot(), { ...DEFAULT_FS_ROUTE_OPTS, acquireLock: () => ({ acquired: true }) });

/** The parent of each folder of a test. */
let base = "";
/** The home folder of the analysis, which holds its workspace. */
let home = "";
/** A folder of the Local files of the project. */
let study = "";
/** The download folder of the project, inside `study`. */
let downloads = "";
/** A folder that the project does not have. */
let outside = "";
let workspace = "";

beforeEach(async () => {
    freshDb();
    // The workspace-root memo is process state that outlives freshDb().
    invalidateWorkspaceRoot();
    base = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-fs-links-")));
    [home, study, outside] = [join(base, "home"), join(base, "study"), join(base, "outside")];
    downloads = join(study, "downloads");
    for (const folder of [home, study, downloads, outside]) mkdirSync(folder);
    for (const folder of [study, downloads, outside]) writeFileSync(join(folder, "table.csv"), CSV);
    (await writeMarker(home, "A1"))._unsafeUnwrap();
    insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis({ id: "a1", createdAt: 1, updatedAt: 1, name: asStr256("Study"), slug: "study", anchorId: "A1", projectId: "p1" });
    attachTestSource("a1", study, true);
    setDownloadDir("p1", downloads)._unsafeUnwrap();
    workspace = (await workspaceRootForAnalysisId("a1"))._unsafeUnwrap();
    mkdirSync(join(workspace, "runs"), { recursive: true });
    writeFileSync(join(workspace, "runs", "table.csv"), CSV);
});

afterEach(() => {
    invalidateWorkspaceRoot();
    rmSync(base, { recursive: true, force: true });
});

/** The status of the preview and of the read of `path`, and the detail code of a refusal. */
async function answers(path: string, analysisId: string | null = "a1"): Promise<Record<"preview" | "read", unknown>> {
    const query = `path=${encodeURIComponent(path)}${analysisId === null ? "" : `&analysisId=${analysisId}`}`;
    const answer = async (route: "preview" | "read"): Promise<unknown> => {
        const response = await app.request(`/${route}?${query}`);
        if (response.status === 200) return (await response.text()).includes("a,b") ? "the file" : "200 with other content";
        const { error, details } = await errorBody(response);
        return { status: response.status, error, details };
    };
    return { preview: await answer("preview"), read: await answer("read") };
}

const OPENS = { preview: "the file", read: "the file" };
const refusal = { status: 403, error: "forbidden", details: { code: "outside_project" } };
const REFUSED = { preview: refusal, read: refusal };

describe("a link in a folder that an agent can write", () => {
    test("a link of the workspace to a file outside the project is refused (scenario: A link of the workspace that leads outside)", async () => {
        symlinkSync(join(outside, "table.csv"), join(workspace, "runs", "link.csv"));
        expect(await answers(join(workspace, "runs", "link.csv"))).toEqual(REFUSED);
    });

    test("a path through a folder link that leads outside is refused, and so is the folder", async () => {
        symlinkSync(outside, join(workspace, "runs", "away"));
        expect(await answers(join(workspace, "runs", "away", "table.csv"))).toEqual(REFUSED);
        expect(await answers(join(workspace, "runs", "away"))).toEqual(REFUSED);
    });

    test("a relative link, a chain of links, and a link to the parent of the project are refused", async () => {
        symlinkSync("../../../../../outside/table.csv", join(workspace, "runs", "relative.csv"));
        symlinkSync("relative.csv", join(workspace, "runs", "chain.csv"));
        symlinkSync(base, join(workspace, "runs", "up"));
        for (const path of ["relative.csv", "chain.csv", "up/outside/table.csv"]) {
            expect({ path, ...(await answers(join(workspace, "runs", path))) }).toEqual({ path, ...REFUSED });
        }
    });

    test("a link of the download folder is refused, also when the download folder is inside a folder of the person (scenario: A link of the download folder)", async () => {
        symlinkSync(join(outside, "table.csv"), join(downloads, "link.csv"));
        expect(await answers(join(downloads, "link.csv"))).toEqual(REFUSED);
    });

    test("a link of the person into the workspace does not open a link of the workspace that leads outside", async () => {
        symlinkSync(join(outside, "table.csv"), join(workspace, "runs", "link.csv"));
        symlinkSync(join(workspace, "runs"), join(study, "results"));
        expect(await answers(join(study, "results", "link.csv"))).toEqual(REFUSED);
        expect(await answers(join(study, "results", "table.csv"))).toEqual(OPENS);
    });

    test("a link to the workspace, to the download folder, and to the Local files opens (scenario: A link inside the project)", async () => {
        for (const [index, target] of [join(workspace, "runs", "table.csv"), join(downloads, "table.csv"), join(study, "table.csv")].entries()) {
            symlinkSync(target, join(workspace, `link${index}.csv`));
            expect({ target, ...(await answers(join(workspace, `link${index}.csv`))) }).toEqual({ target, ...OPENS });
        }
    });

    test("a link to nothing answers 404, as an absent path", async () => {
        symlinkSync(join(outside, "none.csv"), join(workspace, "dead.csv"));
        expect(await answers(join(workspace, "dead.csv"))).toMatchObject({ preview: { status: 404 }, read: { status: 404 } });
    });

    test("links that form a loop answer 404", async () => {
        symlinkSync("two", join(workspace, "one"));
        symlinkSync("one", join(workspace, "two"));
        expect(await answers(join(workspace, "one"))).toMatchObject({ preview: { status: 404 }, read: { status: 404 } });
    });
});

describe("the folders and the links of the rule", () => {
    test("a `..` after a link starts from the target of the link", async () => {
        mkdirSync(join(study, "sub"));
        mkdirSync(join(outside, "sub"));
        symlinkSync(join(study, "sub"), join(workspace, "in"));
        symlinkSync(join(outside, "sub"), join(workspace, "out"));
        symlinkSync("in/../table.csv", join(workspace, "inside.csv"));
        symlinkSync(`${workspace}/out/../table.csv`, join(study, "entry.csv"));
        expect(await answers(join(workspace, "inside.csv"))).toEqual(OPENS);
        expect(await answers(join(study, "entry.csv"))).toEqual(REFUSED);
    });

    test("the download folder below a link of its parent, as the project stores it", async () => {
        symlinkSync(study, join(base, "study-link"));
        setDownloadDir("p1", join(base, "study-link", "downloads"))._unsafeUnwrap();
        symlinkSync(join(outside, "table.csv"), join(downloads, "link.csv"));
        symlinkSync(join(downloads, "table.csv"), join(workspace, "good.csv"));
        expect(await answers(join(downloads, "link.csv"))).toEqual(REFUSED);
        expect(await answers(join(workspace, "good.csv"))).toEqual(OPENS);
    });

    test("another spelling of the download folder and of the path, on a disk with no regard to case", async () => {
        if (!existsSync(join(study, "DOWNLOADS"))) return;
        setDownloadDir("p1", join(study, "DOWNLOADS"))._unsafeUnwrap();
        symlinkSync(join(outside, "table.csv"), join(downloads, "link.csv"));
        symlinkSync(join(study, "Downloads", "TABLE.csv"), join(workspace, "good.csv"));
        for (const spelling of ["downloads", "Downloads"]) expect(await answers(join(study, spelling, "link.csv"))).toEqual(REFUSED);
        expect(await answers(join(workspace, "good.csv"))).toEqual(OPENS);
    });

    test("the default download folder of a project whose folder has no setting", async () => {
        db()._unsafeUnwrap().run("UPDATE projects SET download_dir = NULL");
        mkdirSync(join(home, "downloads"));
        symlinkSync(join(outside, "table.csv"), join(home, "downloads", "link.csv"));
        expect(await answers(join(home, "downloads", "link.csv"))).toEqual(REFUSED);
    });

    test("while the disk does not show the folder of the analysis, each link must stay inside the project, and a path with no link opens", async () => {
        symlinkSync(join(outside, "table.csv"), join(workspace, "link.csv"));
        symlinkSync(join(outside, "table.csv"), join(study, "link.csv"));
        rmSync(join(home, ".inflexa", "id"));
        invalidateWorkspaceRoot();
        expect(await answers(join(workspace, "link.csv"))).toEqual(REFUSED);
        expect(await answers(join(study, "link.csv"))).toEqual(REFUSED);
        expect(await answers(join(study, "table.csv"))).toEqual(OPENS);
    });

    test("while the disk does not show the folder of the project, the download folder is not known, and each link must stay inside the project", async () => {
        const lost = join(base, "lost");
        insertAnchor({ id: "A2", createdAt: 1, updatedAt: 1, cachedPath: lost, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        db()._unsafeUnwrap().run("UPDATE projects SET download_dir = NULL, anchor_id = 'A2'");
        symlinkSync(join(outside, "table.csv"), join(study, "link.csv"));
        expect(await answers(join(study, "link.csv"))).toEqual(REFUSED);
        expect(await answers(join(workspace, "runs", "table.csv"))).toEqual(OPENS);
    });

    test("a path goes through 40 links, and 41 links answer 404", async () => {
        symlinkSync("table.csv", join(study, "l1"));
        for (let i = 2; i <= 41; i += 1) symlinkSync(`l${i - 1}`, join(study, `l${i}`));
        // The kernel of macOS refuses the open of a path with more than 32 links, but the server opens a path with none.
        expect(await answers(join(study, "l40"))).toEqual(OPENS);
        expect(await answers(join(study, "l41"))).toMatchObject({ preview: { status: 404 }, read: { status: 404 } });
    });

    test("the folder list does not have the rule, because the file picker sends an analysis to it", async () => {
        symlinkSync(outside, join(workspace, "away"));
        expect((await app.request(`/list?path=${encodeURIComponent(join(workspace, "away"))}&analysisId=a1`)).status).toBe(200);
    });

    test.skipIf(process.platform === "win32")("a FIFO answers 400, as with no analysis", async () => {
        expect(Bun.spawnSync(["mkfifo", join(workspace, "pipe")]).exitCode).toBe(0);
        const expected = { status: 400, error: "validation_error" };
        expect(await answers(join(workspace, "pipe"))).toMatchObject({ preview: expected, read: expected });
    });
});

describe("each other path", () => {
    test("a link of the person in a folder of the project opens a file outside (scenario: A link of the person)", async () => {
        symlinkSync(join(outside, "table.csv"), join(study, "link.csv"));
        expect(await answers(join(study, "link.csv"))).toEqual(OPENS);
    });

    test("a path with no link opens: a file of the workspace, of the project, and outside", async () => {
        for (const path of [join(workspace, "runs", "table.csv"), join(study, "table.csv"), join(outside, "table.csv")]) {
            expect({ path, ...(await answers(path)) }).toEqual({ path, ...OPENS });
        }
    });

    test("a request with no analysis opens each link (scenario: A link with no analysis)", async () => {
        symlinkSync(join(outside, "table.csv"), join(workspace, "runs", "link.csv"));
        expect(await answers(join(workspace, "runs", "link.csv"), null)).toEqual(OPENS);
    });
});

describe("a read within a folder", () => {
    /** The folder of a report, in the workspace, with a file beside the report. */
    let report = "";
    beforeEach(() => {
        report = join(workspace, "report");
        mkdirSync(join(report, "images"), { recursive: true });
        writeFileSync(join(report, "images", "table.csv"), CSV);
    });

    /** The content or the error of the read of `path` within `folder`, with no analysis and with one. */
    async function readWithin(folder: string, path: string): Promise<unknown[]> {
        const query = `path=${encodeURIComponent(path)}&within=${encodeURIComponent(folder)}`;
        const answer = async (more: string): Promise<unknown> => {
            const response = await app.request(`/read?${query}${more}`);
            if (response.status === 200) return response.text();
            const { error, details } = await errorBody(response);
            return { status: response.status, error, details };
        };
        return [await answer(""), await answer("&analysisId=a1")];
    }

    const forbidden = { status: 403, error: "forbidden", details: undefined };
    const absent = { status: 404, error: "not_found", details: undefined };

    test("a file below the folder opens, also through a link that stays below it (scenario: A file below the folder)", async () => {
        symlinkSync(join("images", "table.csv"), join(report, "link.csv"));
        expect(await readWithin(report, join(report, "images", "table.csv"))).toEqual([CSV, CSV]);
        expect(await readWithin(report, join(report, "link.csv"))).toEqual([CSV, CSV]);
    });

    test("a link that leads outside the folder is refused, as a file and as a folder (scenario: A link that leads outside the folder)", async () => {
        symlinkSync(join(outside, "table.csv"), join(report, "link.csv"));
        symlinkSync(outside, join(report, "away"));
        expect(await readWithin(report, join(report, "link.csv"))).toEqual([forbidden, refusal]);
        expect(await readWithin(report, join(report, "away", "table.csv"))).toEqual([forbidden, refusal]);
    });

    test("a link to a different folder of the project is refused (scenario: A link to a different folder of the project)", async () => {
        symlinkSync(join(study, "table.csv"), join(report, "link.csv"));
        expect(await readWithin(report, join(report, "link.csv"))).toEqual([forbidden, forbidden]);
    });

    test("a path outside the folder is refused: a `..`, and a folder whose name starts with the name of the folder (scenario: A path outside the folder)", async () => {
        mkdirSync(`${report}-2`);
        writeFileSync(join(`${report}-2`, "table.csv"), CSV);
        for (const path of [`${report}/../runs/table.csv`, join(`${report}-2`, "table.csv")]) {
            expect({ path, answers: await readWithin(report, path) }).toEqual({ path, answers: [forbidden, forbidden] });
        }
    });

    test("a path outside the folder gives the same answer for a file, an absent file, a loop of links, and a file below an unreadable folder (scenario: A path outside the folder tells nothing)", async () => {
        symlinkSync("two", join(outside, "one"));
        symlinkSync("one", join(outside, "two"));
        mkdirSync(join(outside, "closed"));
        writeFileSync(join(outside, "closed", "table.csv"), CSV);
        chmodSync(join(outside, "closed"), 0o000);
        try {
            for (const name of ["table.csv", "none.csv", "one", "closed/table.csv"]) {
                expect({ name, answers: await readWithin(report, join(outside, name)) }).toEqual({ name, answers: [forbidden, forbidden] });
            }
        } finally {
            chmodSync(join(outside, "closed"), 0o755);
        }
    });

    test("a folder behind a link of the person opens its files (scenario: A folder behind a link)", async () => {
        symlinkSync(report, join(study, "report-link"));
        const folder = join(study, "report-link");
        expect(await readWithin(folder, join(folder, "images", "table.csv"))).toEqual([CSV, CSV]);
    });

    test("an absent file below the folder answers 404 (scenario: An absent file below the folder)", async () => {
        expect(await readWithin(report, join(report, "none.csv"))).toEqual([absent, absent]);
        expect(await readWithin(join(report, "none"), join(report, "none", "table.csv"))).toEqual([absent, absent]);
    });

    test("an empty and a relative folder answer 400, and no byte (scenario: A folder that is not absolute)", async () => {
        const invalid = { status: 400, error: "validation_error", details: { formErrors: [], fieldErrors: { within: ["The path must be absolute."] } } };
        for (const folder of ["", "report"]) {
            expect({ folder, answers: await readWithin(folder, join(report, "images", "table.csv")) }).toEqual({ folder, answers: [invalid, invalid] });
        }
    });
});
