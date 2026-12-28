import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeLocalAuth } from "@inflexa-ai/harness";
import type { DiskFilesDeps } from "@inflexa-ai/harness/workspace/disk-files.js";

import { db } from "../../../db/primary.ts";
import { createProject, insertAnchor, writeStagedFiles } from "../../../db/primary_mutation.ts";
import { getProjectSource, listFileKeys } from "../../../db/primary_query.ts";
import { present } from "../../../lib/present.ts";
import { asStr256 } from "../../../lib/types.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import { attachTestSource, freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { writeOldFile } from "../../../test_support/old_file.ts";
import { lastingIdentityOf } from "../../staging/staging.ts";
import { diskFileKeys } from "../disk_file_keys.ts";

type DirectoryOf = DiskFilesDeps["directoryOf"];
type Session = Parameters<DirectoryOf>[0];

let home: string;
let own: Session;
let sourceId: string;
const directoryOf: DirectoryOf = (_session, root) => Promise.resolve(join(home, root.kind));

beforeEach(() => {
    freshDb();
    home = mkdtempSync(join(tmpdir(), "disk-keys-"));
    for (const folder of ["own", "sibling", "index_root"]) mkdirSync(join(home, folder));
    insertAnchor({ id: "n1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    const projectId = createProject({ name: asStr256("P1"), description: null, tags: [] })._unsafeUnwrap().id;
    for (const id of ["a1", "a2"]) insertTestAnalysis(buildAnalysis({ id, name: asStr256(id), slug: id, anchorId: "n1", projectId }));
    attachTestSource("a1", home, true);
    sourceId = present(getProjectSource(projectId)._unsafeUnwrap(), "the source of the project").source.id;
    own = { identity: { user: "local", org: "local" }, auth: makeLocalAuth(), scope: { kind: "analysis", analysisId: "a1", projectId } };
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

describe("the keys that the harness asks for", () => {
    test("each root has the keys of its owner, and a find makes none", async () => {
        const keys = diskFileKeys(directoryOf);
        writeOldFile(join(home, "original.png"), "x");
        const identity = lastingIdentityOf(statSync(join(home, "original.png"), { bigint: true }));
        writeStagedFiles(sourceId, [{ path: "a.png", versionTag: "1:1:1", sizeBytes: 1, sha256: "a".repeat(64), identity }])._unsafeUnwrap();
        for (const folder of ["own", "sibling"]) writeOldFile(join(home, folder, "a.png"), folder);
        const roots = [
            { root: { kind: "own" }, owner: { kind: "analysis", id: "a1" } },
            { root: { kind: "sibling", analysisId: "a2" }, owner: { kind: "analysis", id: "a2" } },
            { root: { kind: "index_root", indexRootId: sourceId }, owner: { kind: "index_root", id: sourceId } },
        ] as const;
        for (const { root, owner } of roots) {
            const [none, found] = (await keys.findKeys(own, root, ["gone.png", "a.png"]))._unsafeUnwrap();
            expect([none, typeof found, listFileKeys(owner)._unsafeUnwrap().length]).toEqual([null, "string", 0]);
            expect((await keys.makeKeys(own, root, ["gone.png", "a.png"]))._unsafeUnwrap()).toEqual([null, found ?? ""]);
            expect(
                listFileKeys(owner)
                    ._unsafeUnwrap()
                    .map((row) => row.path),
            ).toEqual(["a.png"]);
        }
    });

    test("the tree of a profile has no keys", async () => {
        const session: Session = { ...own, scope: { kind: "index_root", indexRootId: sourceId } };
        writeOldFile(join(home, "own", "a.png"), "x");
        const keys = diskFileKeys(directoryOf);
        expect((await keys.findKeys(session, { kind: "own" }, ["a.png"]))._unsafeUnwrap()).toEqual([null]);
        expect((await keys.makeKeys(session, { kind: "own" }, ["a.png"]))._unsafeUnwrap()).toEqual([null]);
    });

    test("a root that does not resolve is a failure, and not a file with no key", async () => {
        const keys = diskFileKeys(() => Promise.reject(new Error("no drive")));
        expect((await keys.findKeys(own, { kind: "own" }, ["a.png"]))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "fileKeys.find" });
        expect((await keys.makeKeys(own, { kind: "own" }, ["a.png"]))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "fileKeys.make" });
    });

    test("an error of SQLite is a failure, and not a file with no key", async () => {
        const keys = diskFileKeys(directoryOf);
        writeOldFile(join(home, "own", "a.png"), "x");
        db()._unsafeUnwrap().run("ALTER TABLE file_keys RENAME TO hidden_keys");
        expect((await keys.findKeys(own, { kind: "own" }, ["a.png"]))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "fileKeys.find" });
        expect((await keys.makeKeys(own, { kind: "own" }, ["a.png"]))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "fileKeys.make" });
    });
});
