import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { randomUUIDv7 } from "bun";

import { addItems, createProject } from "../db/primary_mutation.ts";
import { listFileKeys } from "../db/primary_query.ts";
import { present } from "../lib/present.ts";
import { asStr256 } from "../lib/types.ts";
import { settleKeysOfSource, stagedDirIn, type KeyPlace } from "../modules/project/file_keys.ts";
import { DEFAULT_LINK, type LinkCall } from "../modules/staging/link.ts";
import { runPass, SOURCE_RECORDS, type SourceRecords } from "../modules/staging/pass.ts";
import { readProtectedFolders } from "../modules/staging/rules.ts";
import type { FileKeyOwner } from "../types/file_key.ts";
import type { ProjectId } from "../types/project.ts";
import { memoryProfileRows } from "./source_store.ts";

/** `copy`: the drive of the person takes no hard link. */
export type StageHow = "link" | "copy";

const LINKS: Record<StageHow, LinkCall> = {
    link: DEFAULT_LINK,
    copy: () => Promise.reject(Object.assign(new Error("no links here"), { code: "ENOTSUP" })),
};

/** What a test changes in a pass. */
export type KeyedPassOpts = {
    readonly records?: SourceRecords;
    /** Runs after the pass and before the keys settle. */ readonly beforeSettle?: () => Promise<void>;
};

/** A source with one folder of a person, over the real pass and the real SQLite. */
export type KeyedSource = {
    readonly owner: Extract<FileKeyOwner, { kind: "index_root" }>;
    readonly projectId: ProjectId;
    readonly sourcesDir: string;
    readonly stagedDir: string;
    /** The path of a file of the person in the source. */
    readonly inSource: (path: string) => string;
    readonly place: (path: string) => KeyPlace;
    /** A pass, then the settle of the keys, as the queue of the source runs them. `false`: the pass failed, thus no key settled. */
    readonly pass: (how?: StageHow, opts?: KeyedPassOpts) => Promise<boolean>;
};

/** Make a {@link KeyedSource} of the folder `mine` in a new project. The staged entries go below `root`. */
export function keyedSource(root: string, mine: string): KeyedSource {
    mkdirSync(mine, { recursive: true });
    const projectId = createProject({ name: asStr256(`p-${randomUUIDv7()}`), description: null, tags: [] })._unsafeUnwrap().id;
    const added = addItems(projectId, [{ id: randomUUIDv7(), path: mine, isDir: true }], randomUUIDv7(), new Set([mine]))._unsafeUnwrap();
    const sourceId = present(added.sourceId, "the source");
    const { entry } = present(added.items[0], "the item");
    const owner = { kind: "index_root", id: sourceId } as const;
    const sourcesDir = join(root, "sources");
    const inSource = (path: string): string => `${entry}/${path}`;
    return {
        owner,
        projectId,
        sourcesDir,
        stagedDir: stagedDirIn(sourcesDir, sourceId),
        inSource,
        place: (path) => ({ path: inSource(path), root: mine, below: path, alone: false }),
        pass: async (how = "link", { records = SOURCE_RECORDS, beforeSettle } = {}) => {
            const before = listFileKeys(owner)._unsafeUnwrap();
            const outcome = await runPass(sourceId, "refresh", {
                sourcesDir,
                records,
                profileStatus: memoryProfileRows().status,
                link: LINKS[how],
                protectedFolders: () => readProtectedFolders(),
                publish: (_sourceId, fn) => fn(),
                arrived: () => false,
            });
            if (outcome.isErr() || outcome.value.kind === "gone") return false;
            await beforeSettle?.();
            (await settleKeysOfSource(sourceId, before, outcome.value.lostSight))._unsafeUnwrap();
            return true;
        },
    };
}
