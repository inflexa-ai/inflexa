import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { randomUUIDv7 } from "bun";

import { addItems, createProject } from "../db/primary_mutation.ts";
import { getSourceState, listFileKeys, listItemsOfSource, PASS_PAGE_SIZE } from "../db/primary_query.ts";
import { present } from "../lib/present.ts";
import { asStr256 } from "../lib/types.ts";
import { settleKeysOfSource, stagedDirIn, type KeyPlace } from "../modules/project/file_keys.ts";
import { DEFAULT_LINK, type LinkCall } from "../modules/staging/link.ts";
import { runPass, SOURCE_RECORDS, stageArrived, type ArrivedOutcome, type PassOpts, type SourceRecords } from "../modules/staging/pass.ts";
import { readProtectedFolders } from "../modules/staging/rules.ts";
import type { FileKeyOwner } from "../types/file_key.ts";
import type { ProjectId } from "../types/project.ts";
import { memoryProfileRows, recordsOf } from "./source_store.ts";

/** `copy`: the drive of the person takes no hard link. */
export type StageHow = "link" | "copy";

const LINKS: Record<StageHow, LinkCall> = {
    link: DEFAULT_LINK,
    copy: () => Promise.reject(Object.assign(new Error("no links here"), { code: "ENOTSUP" })),
};

/** What a test changes in a pass. */
export type KeyedPassOpts = {
    readonly records?: SourceRecords;
    /** Runs one time during the pass, after its walk and before its first stage of a new file. */
    readonly afterWalk?: () => Promise<void>;
    /** Runs after the pass and before the keys settle. */
    readonly beforeSettle?: () => Promise<void>;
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
    /** Whether the last pass proved each file of the source, and each identity that a record or a live key row holds. */
    readonly known: () => { readonly isWhole: boolean; readonly identities: ReadonlySet<string | null> };
    /** Add another folder or file of the person, and give its entry in the source. */
    readonly add: (path: string, isDir: boolean) => string;
    /** Stage a complete file of the folder `mine` as a download does: beside a pass, and with no pass. */
    readonly arrive: (path: string, how?: StageHow) => Promise<ArrivedOutcome[]>;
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
    const opts = (how: StageHow): Pick<PassOpts, "sourcesDir" | "link" | "publish"> => ({
        sourcesDir,
        link: LINKS[how],
        publish: <T>(_sourceId: string, fn: () => Promise<T>): Promise<T> => fn(),
    });
    return {
        owner,
        projectId,
        sourcesDir,
        stagedDir: stagedDirIn(sourcesDir, sourceId),
        inSource,
        place: (path) => ({ path: inSource(path), root: mine, below: path, alone: false }),
        pass: async (how = "link", { records = SOURCE_RECORDS, afterWalk, beforeSettle } = {}) => {
            let isWalking = true;
            const before = listFileKeys(owner)._unsafeUnwrap();
            const outcome = await runPass(sourceId, "refresh", {
                ...opts(how),
                link: async (from, to) => {
                    if (isWalking) {
                        isWalking = false;
                        await afterWalk?.();
                    }
                    await LINKS[how](from, to);
                },
                records,
                profileStatus: memoryProfileRows().status,
                protectedFolders: () => readProtectedFolders(),
                arrived: () => false,
            });
            if (outcome.isErr() || outcome.value.kind === "gone") return false;
            await beforeSettle?.();
            (await settleKeysOfSource(sourceId, before, outcome.value.sight))._unsafeUnwrap();
            return true;
        },
        known: () => {
            const live = listFileKeys(owner)
                ._unsafeUnwrap()
                .filter((row) => row.goneAt === null);
            return {
                isWhole: getSourceState(sourceId)._unsafeUnwrap()?.recordsWhole === true,
                identities: new Set([...recordsOf(sourceId), ...live].map((one) => one.identity)),
            };
        },
        add: (path, isDir) => {
            const { items } = addItems(projectId, [{ id: randomUUIDv7(), path, isDir }], randomUUIDv7(), new Set([path]))._unsafeUnwrap();
            return present(items[0], "the item").entry;
        },
        arrive: async (path, how = "link") => {
            const items = listItemsOfSource(sourceId, "", PASS_PAGE_SIZE)._unsafeUnwrap();
            const item = present(
                items.find((one) => one.entry === entry),
                "the item",
            );
            const bytes = readFileSync(join(mine, path));
            const file = { below: path, sizeBytes: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
            return (
                await stageArrived(sourceId, item, [file], { ...opts(how), protectedFolders: () => readProtectedFolders(), records: SOURCE_RECORDS })
            )._unsafeUnwrap();
        },
    };
}
