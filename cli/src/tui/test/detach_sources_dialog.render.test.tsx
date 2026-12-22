import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { testRender } from "@opentui/solid";

import type { ItemList, ItemView, SourceList, SourceView } from "../../api/sources.ts";
import type { ClientOpts } from "../../client/api.ts";
import { asStr256 } from "../../lib/types.ts";
import { fakeClient } from "../../test_support/fake_client.ts";
import { buildWorkspace } from "../../test_support/builders.ts";
import { dialogHostNode } from "../../test_support/dialog_harness.tsx";
import { settleFrame } from "../../test_support/tui.ts";
import { dialogClear, dialogPush } from "../components/dialog/dialog_host.tsx";
import type { Workspace } from "../contexts/workspace.ts";
import { openDetachSources } from "../commands.tsx";
import type { Analysis } from "../../types/analysis.ts";
import { isWhitespace } from "../../lib/text.ts";

// The flat list of the Local files drives the REAL `analysis.remove-input` flow, which removes items of the project,
// against a fake client of the server, which lists the source and its items and records each remove. The server's own
// remove is tested in `server/routes/test/sources.test.ts`.

const analysis: Analysis = { id: "a1", createdAt: 0, updatedAt: 0, name: asStr256("rna-seq"), slug: "rna-seq", anchorId: "anchor-1", projectId: "p1" };

let anchorDir = "";
let outsideDir = "";
let sources: ItemView[] = [];

const localFiles: SourceView = {
    id: "src1",
    kind: "local",
    name: "Local files",
    state: { kind: "ready" },
    itemCount: 3,
    stagedFiles: 0,
    stagedBytes: 0,
    sizeAlert: false,
    copyWarning: null,
    lastPassCounts: null,
    workPending: false,
};

function sourceView(id: string, path: string, isDir: boolean): ItemView {
    return {
        id,
        entry: path.slice(path.lastIndexOf("/") + 1),
        path,
        isDir,
        standing: false,
        state: { kind: "ready", stagedFiles: 1, stagedBytes: 1, skippedFiles: 0, refusedFiles: 0, uncopiedFiles: 0 },
    };
}

beforeEach(() => {
    // realpath so the paths match the canonical form that the server gives, on macOS too.
    anchorDir = realpathSync(mkdtempSync(join(tmpdir(), "rm-sources-")));
    outsideDir = realpathSync(mkdtempSync(join(tmpdir(), "rm-sources-far-")));
    writeFileSync(join(anchorDir, "counts.tsv"), "x".repeat(2048));
    mkdirSync(join(anchorDir, "data"));
    writeFileSync(join(outsideDir, "matrix.mtx"), "x");
    // The rows of `GET {P}/sources`, the newest attach first.
    sources = [
        sourceView("s1", join(anchorDir, "counts.tsv"), false),
        sourceView("s2", join(anchorDir, "data"), true),
        sourceView("s3", join(outsideDir, "matrix.mtx"), false),
    ];
});

afterEach(() => {
    dialogClear();
    for (const dir of [anchorDir, outsideDir]) rmSync(dir, { recursive: true, force: true });
});

/** A fake server that lists `sources` and detaches a source, or refuses each detach with `refusal`. */
function server(refusal: { status: number; body: unknown } | null = null): { opts: ClientOpts; detaches: () => string[] } {
    const client = fakeClient((req) => {
        if (req.method === "GET" && req.path.startsWith(`/api/v1/projects/${analysis.projectId}/sources/src1/items`)) {
            const list: ItemList = { items: sources, total: sources.length, page: 0, perPage: 200, hasMore: false };
            return { status: 200, body: list };
        }
        if (req.method === "GET" && req.path.startsWith(`/api/v1/projects/${analysis.projectId}/sources`)) {
            const list: SourceList = { sources: [localFiles], total: 1, page: 0, perPage: 200, hasMore: false };
            return { status: 200, body: list };
        }
        if (req.method === "DELETE" && req.path.startsWith(`/api/v1/projects/${analysis.projectId}/sources/src1/items/`)) {
            return refusal ?? { status: 200, body: { removed: true } };
        }
        return { status: 404, body: { error: "not_found", message: `No route for ${req.method} ${req.path}.` } };
    });
    return {
        opts: client.opts,
        detaches: () => client.requests.filter((r) => r.method === "DELETE").map((r) => r.path.slice(r.path.lastIndexOf("/") + 1)),
    };
}

function ws(): Workspace {
    return buildWorkspace({ analysis, workingDir: anchorDir });
}

type Setup = Awaited<ReturnType<typeof testRender>>;

async function settle(setup: Setup): Promise<string> {
    return settleFrame(setup, 20);
}

/**
 * The frame with every space, newline, and box-drawing glyph removed. An absolute path is longer
 * than the panel, so the list wraps it mid-string and a literal `toContain` on the path can never
 * match. These paths hold no spaces, so collapsing the frame reassembles them exactly.
 */
function flat(frame: string): string {
    return Array.from(frame)
        .filter((char) => !isWhitespace(char) && !(char >= "\u2500" && char <= "\u257f"))
        .join("");
}

/** Run the real `analysis.remove-input` flow against the fake server and push the dialog it opens onto the host. */
async function openList(workspace: Workspace, opts: ClientOpts): Promise<void> {
    await openDetachSources({ ...workspace, openDialog: (render) => dialogPush(render) }, opts);
}

describe("the flat list of the Local files", () => {
    test("names each source by its path, marking a directory", async () => {
        const s = server();
        const setup = await testRender(dialogHostNode(ws()), { width: 120, height: 26 });
        try {
            await settle(setup);
            await openList(ws(), s.opts);
            const frame = await settle(setup);
            expect(flat(frame)).toContain(join(anchorDir, "counts.tsv"));
            expect(flat(frame)).toContain(`${join(anchorDir, "data")}${sep}`);
            expect(frame).toContain("directory");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("a source outside the folder of the analysis is listed without any navigation", async () => {
        const s = server();
        const setup = await testRender(dialogHostNode(ws()), { width: 120, height: 26 });
        try {
            await settle(setup);
            await openList(ws(), s.opts);
            const frame = await settle(setup);
            expect(flat(frame)).toContain(join(outsideDir, "matrix.mtx"));
        } finally {
            setup.renderer.destroy();
        }
    });

    test("opens in NORMAL, so the first space toggles instead of typing", async () => {
        const s = server();
        const setup = await testRender(dialogHostNode(ws()), { width: 120, height: 26 });
        try {
            await settle(setup);
            await openList(ws(), s.opts);
            let frame = await settle(setup);
            expect(frame).toContain("NORMAL");

            await setup.mockInput.pressKeys([" "]);
            frame = await settle(setup);
            expect(frame).toContain("1 selected");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("two chosen sources detach by their ids, one request each", async () => {
        const s = server();
        const setup = await testRender(dialogHostNode(ws()), { width: 120, height: 26 });
        try {
            await settle(setup);
            await openList(ws(), s.opts);
            await settle(setup);

            await setup.mockInput.pressKeys([" "]);
            setup.mockInput.pressArrow("down");
            await setup.mockInput.pressKeys([" "]);
            setup.mockInput.pressEnter();
            await settle(setup);

            expect(s.detaches()).toEqual(["s1", "s2"]);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("a source on a disk that is gone still lists and still detaches (scenario: Remove a source on a gone disk)", async () => {
        rmSync(outsideDir, { recursive: true, force: true });
        const s = server();
        const setup = await testRender(dialogHostNode(ws()), { width: 120, height: 26 });
        try {
            await settle(setup);
            await openList(ws(), s.opts);
            const frame = await settle(setup);
            expect(flat(frame)).toContain(join(outsideDir, "matrix.mtx"));

            setup.mockInput.pressArrow("down");
            setup.mockInput.pressArrow("down");
            await setup.mockInput.pressKeys([" "]);
            setup.mockInput.pressEnter();
            await settle(setup);

            expect(s.detaches()).toEqual(["s3"]);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("a busy project refuses the first detach, and the rest do not go", async () => {
        const s = server({
            status: 409,
            body: { error: "busy", message: "Cannot detach a source while a run is in flight in the project.", details: { reasons: ["run"] } },
        });
        const setup = await testRender(dialogHostNode(ws()), { width: 120, height: 26 });
        try {
            await settle(setup);
            await openList(ws(), s.opts);
            await settle(setup);

            await setup.mockInput.pressKeys([" "]);
            setup.mockInput.pressArrow("down");
            await setup.mockInput.pressKeys([" "]);
            setup.mockInput.pressEnter();
            await settle(setup);

            expect(s.detaches()).toEqual(["s1"]);
        } finally {
            setup.renderer.destroy();
        }
    });
});
