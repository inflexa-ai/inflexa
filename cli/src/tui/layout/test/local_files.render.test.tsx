import { afterEach, describe, expect, test } from "bun:test";
import { parseColor } from "@opentui/core";
import { testRender } from "@opentui/solid";

import type { ItemView, SourceView } from "../../../api/sources.ts";
import { DEFAULT_THEME_ID, GLYPHS, themes } from "../../../lib/design_system.ts";
import { flatFrame, spanFg } from "../../../test_support/tui.ts";
import { setTheme } from "../../theme.ts";
import { LocalFilesRows, type LocalFilesView } from "../local_files.tsx";

const SOURCE: SourceView = {
    id: "s1",
    kind: "local",
    name: "Local files",
    state: { kind: "ready" },
    itemCount: 4,
    stagedFiles: 12,
    stagedBytes: 2048,
    sizeAlert: true,
    copyWarning: "Staging will copy the files, because the disk cannot link them.",
    lastPassCounts: { files: 12, link: 3 },
    workPending: false,
};

const ITEMS: ItemView[] = [
    {
        id: "i1",
        entry: "counts",
        path: "/data/trial/counts",
        isDir: true,
        standing: false,
        state: { kind: "ready", stagedFiles: 12, stagedBytes: 2048, skippedFiles: 0, refusedFiles: 0, uncopiedFiles: 0 },
    },
    { id: "i2", entry: "raw", path: "/Volumes/lab/raw", isDir: true, standing: false, state: { kind: "unreachable", reason: "absent" } },
    { id: "i3", entry: "meta.tsv", path: "/data/.cache/meta.tsv", isDir: false, standing: false, state: { kind: "refused", rule: "dot_segment" } },
    { id: "i4", entry: "new.csv", path: "/data/trial/new.csv", isDir: false, standing: false, state: { kind: "new" } },
];

const SIZE = { width: 90, height: 14 };

describe("LocalFilesRows", () => {
    afterEach(() => setTheme(DEFAULT_THEME_ID));

    test("shows the state of the source, its alerts, each item with its state, and the count past the page", async () => {
        const view: LocalFilesView = { source: SOURCE, items: ITEMS, total: 6 };
        const setup = await testRender(() => <LocalFilesRows view={view} />, SIZE);
        try {
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("Local files");
            expect(frame).toContain("12 files");
            expect(frame).toContain("more than 500 GB staged");
            expect(frame).toContain("cannot link them");
            expect(frame).toContain("3 links left out.");
            expect(flatFrame(frame)).toContain("itsfilesarealreadythere,undertheirownfolder.");
            expect(frame).toContain(`${GLYPHS.check} counts/ 12 files`);
            expect(frame).toContain(`${GLYPHS.warning} raw/ absent`);
            expect(frame).toContain(`${GLYPHS.cross} meta.tsv refused: dot segment`);
            expect(frame).toContain("new.csv new");
            expect(frame).toContain("2 more items");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("a source that stages shows its progress, and a project with no source says so", async () => {
        const staging: LocalFilesView = {
            source: { ...SOURCE, state: { kind: "staging", done: 3, total: 10 }, sizeAlert: false, copyWarning: null },
            items: [],
            total: 0,
        };
        const setup = await testRender(() => <LocalFilesRows view={staging} />, SIZE);
        try {
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("staging 3 of 10 files");
        } finally {
            setup.renderer.destroy();
        }
        const none = await testRender(() => <LocalFilesRows view={{ source: null, items: [], total: 0 }} />, SIZE);
        try {
            await none.renderOnce();
            expect(none.captureCharFrame()).toContain("no Local files");
        } finally {
            none.renderer.destroy();
        }
    });

    test("each part resolves a themed foreground on a light theme", async () => {
        const LIGHT = "github-light";
        setTheme(LIGHT);
        const setup = await testRender(() => <LocalFilesRows view={{ source: SOURCE, items: ITEMS, total: 4 }} />, SIZE);
        try {
            await setup.renderOnce();
            const colors = themes[LIGHT].colors;
            const white = parseColor("#ffffff");
            for (const needle of ["Local files", "counts/", "12 files", "absent", "refused", "more than 500 GB"]) {
                const fg = spanFg(setup, needle);
                expect(fg).toBeDefined();
                expect(fg?.equals(white)).toBe(false);
            }
            expect(spanFg(setup, "counts/")?.equals(parseColor(colors.fg))).toBe(true);
            expect(spanFg(setup, GLYPHS.check)?.equals(parseColor(colors.success))).toBe(true);
            expect(spanFg(setup, GLYPHS.cross)?.equals(parseColor(colors.error))).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });
});
