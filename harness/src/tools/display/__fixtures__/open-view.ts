/** The messages of a client with views, and the files of a session on a disk, for the tests of `look` and `show`. */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { ModelMessage } from "ai";

import { referenceRecords } from "../../../app/open-view.js";
import { ViewTurnReferenceSchema } from "../../../contracts/turn-references.js";
import type { Querier } from "../../../state/db.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem, type WorkspaceFilesystem } from "../../../workspace/filesystem.js";

/** A message of a person whose app shows `view`, beside `compare` when it compares two, or no file when `view` is absent. */
export function messageWith(
    view?: object,
    {
        compare,
        cut = [],
        showsBeside,
        newTabs,
    }: { readonly compare?: object; readonly cut?: readonly string[]; readonly showsBeside?: boolean; readonly newTabs?: number } = {},
): ModelMessage[] {
    const active = view && { tab: "t", view, compare: compare && { view: compare } };
    const reference = ViewTurnReferenceSchema.parse({
        kind: "view",
        version: 1,
        active,
        cut,
        showsBeside,
        newTabs,
        screen: { theme: "light", width: 900, height: 600 },
    });
    return [{ role: "user", content: "Color this by process" }, ...referenceRecords([reference])];
}

/** The files of these tests have no key, thus no look reads a region. */
export const NO_REGIONS: Querier = { query: () => Promise.reject(new Error("a look read the regions of a file with no key")) };

/** A message of a person in a client with no views, for example a terminal. */
export const FROM_A_TERMINAL: ModelMessage[] = [{ role: "user", content: "Show me the sheet" }];

/**
 * The files of `analysis-001` under `<root>/own`, of the drive `s1` under `<root>/s1/files`, and of the analysis `B` of the project under `<root>/B`.
 * With `leavesAfterRead`, the session loses the drive as soon as it read one file, and the host has none of its own files any more.
 */
export function projectFiles(root: string, { leavesAfterRead = false }: { readonly leavesAfterRead?: boolean } = {}): WorkspaceFilesystem {
    let hasDrive = true;
    const drive = { indexRootId: "s1", name: "Local files", root: { hostPath: join(root, "s1") }, protected: false };
    const files = createWorkspaceFilesystem(
        diskReads({
            resolveWorkspaceRoot: (id) => Promise.resolve(join(root, id === "B" ? "B" : hasDrive ? "own" : "gone")),
            resolveProjectView: () =>
                Promise.resolve({
                    project: { indexRoots: hasDrive ? [drive] : [] },
                    output: null,
                    outputsProtected: false,
                    siblings: [{ analysisId: "B", name: "Cohort B", output: null, outputsProtected: false }],
                }),
        }),
    );
    if (!leavesAfterRead) return files;
    return {
        ...files,
        readFile: (args) =>
            files.readFile(args).map((read) => {
                hasDrive = false;
                return read;
            }),
    };
}

export async function writeFiles(root: string, files: Readonly<Record<string, string | Uint8Array>>): Promise<void> {
    for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), content);
    }
}
