import { randomUUIDv7 } from "bun";
import { appendFileSync, closeSync, existsSync, openSync, readSync, type BigIntStats } from "node:fs";
import { chmod, lstat, mkdir, readdir, readlink, rename, rm, rmdir, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { quarantineReason } from "@inflexa-ai/harness/input-scan/quarantine.js";
import type { DbError as HarnessDbError } from "@inflexa-ai/harness/lib/db-result.js";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import { readIndexRootProfiles, type IndexRootProfileLifecycleStatus } from "@inflexa-ai/harness/state/index-root-profiles.js";
import type { FsError } from "@inflexa-ai/harness/lib/fs-result.js";
import {
    CONFINEMENT_RULE,
    diskVersionOf,
    openBelow,
    type ConfinedKind,
    type ConfinedOutcome,
    type OpenedBelow,
} from "@inflexa-ai/harness/workspace/confined-open.js";
import { err, ok, type Result } from "neverthrow";
import type { ResultAsync } from "neverthrow";
import PQueue from "p-queue";
import { z } from "zod";

import { SIZE_ALERT_BYTES, type PassCause, type PassCounts, type PassReason, type PassReport, type UnreachableReason } from "../../api/sources.ts";
import type { DbError } from "../../db/errors.ts";
import {
    clearStagedFiles,
    deleteStagedFiles,
    deleteTombstones,
    markProfilePending,
    markRecordsNotWhole,
    markSourceBlocked,
    writeArrivedFiles,
    writeSourceState,
    writeStagedFiles,
    type ItemPassOutcome,
    type StagedFile,
} from "../../db/primary_mutation.ts";
import {
    getSource,
    getSourceState,
    listItemsOfSource,
    listLiveItemIds,
    listStagedFiles,
    listTombstones,
    PASS_PAGE_SIZE,
    STAGED_FILE_PAGE,
    TOMBSTONES_FROM_START,
    type StagedFileRecord,
    type WalkItem,
} from "../../db/primary_query.ts";
import { errnoCode } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { foldEntry, isHiddenBelow } from "../../lib/source_entry.ts";
import { ITEM_STATES, SOURCE_RULES, type SourceRule } from "../../types/source.ts";
import { COPY_ON_LINK_ERRORS, copyFromDescriptor, hashDescriptor, type LinkCall } from "./link.ts";
import { breaksPathRule, checkSourcePath, type ProtectedFolders } from "./rules.ts";
import { fileIdentityOf, isIgnoredWalkDir, lastingIdentityOf } from "./staging.ts";

/** The records of the staged files, in the database of the server. */
export type SourceRecords = {
    /** The next page of the records of a source, after `after`, in the byte order of the paths. */
    readonly page: (sourceId: string, after: string | null) => Result<StagedFileRecord[], DbError>;
    readonly clear: (sourceId: string, paths: readonly string[]) => Result<void, DbError>;
    readonly remove: (sourceId: string, paths: readonly string[]) => Result<void, DbError>;
    readonly write: (sourceId: string, files: readonly StagedFile[]) => Result<void, DbError>;
    /** The write of a download. A pass that runs beside it then proves nothing about the source. */
    readonly writeArrived: (sourceId: string, files: readonly StagedFile[]) => Result<void, DbError>;
};

/** The production {@link SourceRecords}. */
export const SOURCE_RECORDS: SourceRecords = {
    page: listStagedFiles,
    clear: clearStagedFiles,
    remove: deleteStagedFiles,
    write: writeStagedFiles,
    writeArrived: writeArrivedFiles,
};

/** The state of the profile of a source, or `null` when the harness holds no profile of it. */
export type ProfileStatusOf = (sourceId: string) => ResultAsync<IndexRootProfileLifecycleStatus | null, HarnessDbError>;

/** The {@link ProfileStatusOf} over the pool of the runtime. */
export function profileStatusOf(pool: Querier): ProfileStatusOf {
    return (sourceId) => readIndexRootProfiles(pool, [sourceId]).map((rows) => rows[0]?.status ?? null);
}

/**
 * Run `fn` under the publish lock of a source. The pass takes it for the check that an item is live and the rename of a
 * file of the item into `files/`, and the remove of an item for the rename of its entry to `.trash/`. Thus a pass that
 * read an item before its remove never publishes a file of it after the rename.
 */
export type PublishLock = <T>(sourceId: string, fn: () => Promise<T>) => Promise<T>;

/** What a pass reads and writes. Tests replace each one. */
export type PassOpts = {
    /** The sources dir of the server. The root of a source is `{sourcesDir}/{sourceId}`. */
    readonly sourcesDir: string;
    readonly records: SourceRecords;
    readonly profileStatus: ProfileStatusOf;
    readonly link: LinkCall;
    readonly protectedFolders: () => Promise<ProtectedFolders>;
    readonly publish: PublishLock;
    /** True for the record path of a download that arrived while the pass runs. The listing of the pass can be older than the file, thus the pass does not remove it. */
    readonly arrived: (rel: string) => boolean;
};

/** The progress of a pass, which the source view shows while the pass runs. */
export type PassProgress = { done: number; total: number | null };

/**
 * What a pass did:
 *
 * - `gone` — the source row is gone. The pass wrote nothing.
 * - `passed` — the pass wrote the state, the report, and the state of each item. `pending`: the profile of the source waits.
 *   `retagged`: a file with equal bytes has a new version, thus the items of the source need a refresh and its profile does not.
 */
export type PassOutcome = { kind: "gone" } | { kind: "passed"; report: PassReport; pending: boolean; retagged: boolean; sight: PassSight };

/** What the settle of the keys must know about a pass. */
export type PassSight = {
    /** A place is not proven that the pass before it proved, or knew nothing about: a file that moved can be there. */
    readonly isLost: boolean;
    /** The count of the changes beside the passes at the start of the pass. A higher count now: one came during the pass or after it. */
    readonly recordChanges: number;
};

/** A failure of a store or of the sources dir. The pass stopped, and a later pass continues from the records. */
export type PassError = { type: "store_failed"; cause: DbError | HarnessDbError } | { type: "io_failed"; op: string; cause: unknown };

const COPY_WIDTH = 4;
const LIST_WIDTH = 16;
const RETRIES = 2;
const REPORT_PATHS = 100;
const SLASH = Buffer.from("/");
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** The reasons of a file that the walk left out by a rule of the walk. The other reasons are files that the pass could not stage. */
const SKIP_REASONS: ReadonlySet<PassReason> = new Set(["dot", "link", "noise", "quarantined", "protected", "special", "name", "case_clash", "uncopied"]);

/** Whether a name that a pass left out for `reason` is proven to be no file of the source. Each other name can be one that moved. */
function provesNoFile(reason: PassReason): boolean {
    switch (reason) {
        case "dot":
        case "link":
        case "noise":
        case "quarantined":
        case "protected":
        case "special":
        case "name":
        case "path_rule":
        case "case_clash":
            return true;
        case "unreadable":
        case "unstable":
        case "copy_failed":
        case "uncopied":
            return false;
        default: {
            const exhaustive: never = reason;
            throw new Error(`unhandled pass reason: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** Platforms where `openBelow` has no `O_NOFOLLOW` and would follow an internal junction or symlink without an `lstat` check first. */
export const NO_O_NOFOLLOW = CONFINEMENT_RULE === "win32" || CONFINEMENT_RULE === "realpath";

/**
 * {@link openBelow} at the real folder of an item that passed the source rules. The open resolves that folder again, thus a
 * file or a folder at another real path fails the open: the rules did not see its folder.
 */
function openInItem<T>(root: string, relative: string, kind: ConfinedKind, use: (opened: OpenedBelow) => Promise<T>): ResultAsync<ConfinedOutcome<T>, FsError> {
    const checked = join(root, relative);
    return openBelow(root, relative, kind, async (opened) => {
        if (opened.realPath !== checked) throw new Error("the folder of the item changed after its check");
        return use(opened);
    });
}

/** Schema of one spooled {@link ItemPassOutcome} line written by {@link ReportBuilder.evictCompleted}. */
const itemPassOutcomeSchema = z.object({
    itemId: z.string(),
    state: z.enum(ITEM_STATES),
    rule: z.enum(SOURCE_RULES).nullable(),
    reason: z.string().nullable(),
    stagedFiles: z.number(),
    stagedBytes: z.number(),
    skippedFiles: z.number(),
    refusedFiles: z.number(),
    uncopiedFiles: z.number(),
}) satisfies z.ZodType<ItemPassOutcome>;

/** Read an NDJSON spool file in fixed 64 KB chunks, yielding non-empty lines with bounded memory. */
function* readNdjsonLines(path: string): Generator<string> {
    if (!existsSync(path)) return;
    const fd = openSync(path, "r");
    const buf = Buffer.allocUnsafe(64 * 1024);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    try {
        for (;;) {
            const n = readSync(fd, buf, 0, buf.length, null);
            if (n === 0) break;
            const text = carry + decoder.write(buf.subarray(0, n));
            const lines = text.split("\n");
            carry = lines.pop() ?? "";
            for (const line of lines) if (line.length > 0) yield line;
        }
        const tail = carry + decoder.end();
        if (tail.length > 0) yield tail;
    } finally {
        closeSync(fd);
    }
}

function* spooledPages(path: string, size: number): Generator<string[]> {
    let page: string[] = [];
    for (const line of readNdjsonLines(path)) {
        page.push(line);
        if (page.length < size) continue;
        yield page;
        page = [];
    }
    if (page.length > 0) yield page;
}

function isUnderEntry(recordPath: string, entry: string): boolean {
    return recordPath === entry || recordPath.startsWith(`${entry}/`);
}

// Excludes device and inode because both change when an external disk reconnects.
function versionTag(facts: BigIntStats): string {
    return `${facts.size}:${facts.mtimeNs}:${facts.ctimeNs}`;
}

/** The record of a staged file. `facts` are of the file of the person, also when the staged entry is a copy of it. */
function recordOf(path: string, facts: BigIntStats, sha256: string): StagedFile {
    return { path, versionTag: versionTag(facts), sizeBytes: Number(facts.size), sha256, identity: lastingIdentityOf(facts) };
}

/** {@link sameFile} across a link or a rename, which can change the change time of the inode. */
function sameContent(a: BigIntStats, b: BigIntStats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
    return sameContent(a, b) && a.ctimeNs === b.ctimeNs;
}

// The byte order of UTF-8 is the order of the records.
function compareBytes(a: string, b: string): number {
    return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function isProtected(facts: BigIntStats, folders: ProtectedFolders): boolean {
    const identity = fileIdentityOf(facts);
    return folders.homeAndAbove.has(identity) || folders.cliFoldersAndAbove.has(identity);
}

/** One live item in a pass: its row, the outcome that the pass writes, and where its files open. */
type ItemRun = {
    readonly item: WalkItem;
    readonly outcome: ItemPassOutcome;
    /**
     * The names of the item that nothing proved yet, from 1 for its root. A folder that was listed to its end adds its
     * names. Only a proof takes one away: that listing, a true record of this pass, or a name that is no file of the
     * source. Thus an item is proven at 0, and a branch that forgets a name leaves it not proven.
     */
    owed: number;
    /** The real path of the folder that each open of a file of the item is confined to. */
    readonly openRoot: string;
    /** The path below {@link openRoot} that the file with the record path `rel` opens at. */
    readonly openRel: (rel: string) => string;
};

/** The counts and the paths of a pass, with at most {@link REPORT_PATHS} paths of each reason, and the counts and the proof of each item. */
class ReportBuilder {
    private readonly doubts: string[] = [];
    private proven = 0;
    private debt = 0;
    readonly counts: PassCounts = { files: 0, staged: 0, unchanged: 0, removed: 0, kept: 0, copied: 0, copiedBytes: 0 };
    readonly paths: Partial<Record<PassReason, string[]>> = {};
    /** The items of the pass by their entry. */
    readonly items = new Map<string, ItemRun>();

    add(reason: PassReason, path: string): void {
        this.counts[reason] = (this.counts[reason] ?? 0) + 1;
        const paths = (this.paths[reason] ??= []);
        if (paths.length < REPORT_PATHS) paths.push(path);
        const item = this.itemOf(path);
        if (item === null) return;
        if (SKIP_REASONS.has(reason)) item.outcome.skippedFiles += 1;
        else item.outcome.refusedFiles += 1;
        if (reason === "uncopied") item.outcome.uncopiedFiles += 1;
    }

    /** A name that the pass leaves out for `reason`. Its proof comes from the reason. */
    leaveOut(reason: PassReason, path: string, item: ItemRun): void {
        this.add(reason, path);
        if (provesNoFile(reason)) item.owed -= 1;
        else this.doubt(path);
    }

    /** Name a place that stays not proven. The debt of its item decides, thus a place with no name only makes the pass less sure. */
    doubt(path: string): void {
        if (this.doubts.length < REPORT_PATHS) this.doubts.push(path);
    }

    private close(item: ItemRun): void {
        if (item.owed === 0) this.proven += 1;
        else this.debt += item.owed;
    }

    /** What the pass proved, at its end. `unprovenPlaces` is `null` when it cannot name each place. */
    proof(): { provenItems: number; unprovenPlaces: readonly string[] | null } {
        for (const item of this.items.values()) this.close(item);
        return { provenItems: this.proven, unprovenPlaces: this.debt === this.doubts.length ? this.doubts : null };
    }

    /** A staged or kept file of the item of `rel`, with a hash. */
    staged(rel: string, sizeBytes: number): void {
        const item = this.itemOf(rel);
        if (item === null) return;
        item.outcome.stagedFiles += 1;
        item.outcome.stagedBytes += sizeBytes;
    }

    /** The item whose entry is `rel` or a folder above it. No entry is above another entry, thus at most one matches. */
    itemOf(rel: string): ItemRun | null {
        for (let end = rel.length; end > 0; end = rel.lastIndexOf("/", end - 1)) {
            const item = this.items.get(rel.slice(0, end));
            if (item !== undefined) return item;
        }
        return null;
    }

    /** Spool completed item outcomes (not in `pinned`) to `spoolPath` once the in-memory map reaches one page. */
    evictCompleted(pinned: ReadonlySet<string>, spoolPath: string): void {
        if (this.items.size < PASS_PAGE_SIZE) return;
        const lines: string[] = [];
        for (const [entry, itemRun] of this.items) {
            if (pinned.has(entry)) continue;
            lines.push(JSON.stringify(itemRun.outcome));
            this.close(itemRun);
            this.items.delete(entry);
        }
        if (lines.length > 0) appendFileSync(spoolPath, `${lines.join("\n")}\n`);
    }
}

/** What the walk gives the merge, in the byte order of the record paths. */
type WalkEvent =
    | {
          readonly kind: "file";
          readonly rel: string;
          readonly tag: string;
          readonly size: number;
          readonly dev: bigint;
          readonly ino: bigint;
          readonly identity: string | null;
          readonly item: ItemRun;
      }
    /** An entry that the walk could not read, or an unreachable item: its record, and each record under it, stay. */
    | { readonly kind: "keep"; readonly rel: string; readonly owner: string }
    /** A refused item: its records have their hashes cleared, its staged entry moves to `.trash/`, and its records go. */
    | { readonly kind: "refused"; readonly rel: string; readonly entry: string };

/** One entry of a folder, sorted by `key`: the bytes of its name, and `/` after the name of a folder. */
type Child = { readonly key: Buffer; readonly name: string } & ({ readonly kind: "folder"; readonly rel: string } | WalkEvent);

type WalkContext = {
    /** The real path of the folder of the item, which the walk confines each open to. */
    readonly root: string;
    readonly item: ItemRun;
    readonly folders: ProtectedFolders;
    readonly report: ReportBuilder;
    readonly opens: PQueue;
    /** `files/` of the root of the source. */
    readonly filesDir: string;
};

/** The record path of `below`, a path below the folder of the item: the entry for a file item, else the entry then the path. */
function recordRel(ctx: WalkContext, below: string): string {
    if (!ctx.item.item.isDir) return ctx.item.item.entry;
    return below === "" ? ctx.item.item.entry : `${ctx.item.item.entry}/${below}`;
}

/** A listing of a folder: the names as bytes, and the path that the listing read. `went`: no folder is there any more. */
type Listing =
    | { readonly kind: "listed"; readonly names: readonly Buffer[]; readonly at: string }
    | { readonly kind: "unreadable" }
    | { readonly kind: "protected" }
    | { readonly kind: "went" };

/**
 * List the folder `rel` below the root by the confinement rule. Linux lists the open descriptor through its link in
 * `/proc/self/fd`. macOS cannot list a descriptor, thus it lists the real path of the descriptor: a swap of the
 * folder after the open can give the names of another folder, never a file of it, because each child opens by the
 * confinement rule again.
 */
async function listFolder(ctx: WalkContext, rel: string): Promise<Listing> {
    if (NO_O_NOFOLLOW && rel !== "") {
        const entryFacts = await lstat(join(ctx.root, rel)).catch(() => null);
        if (entryFacts?.isSymbolicLink()) return { kind: "unreadable" };
    }
    const listed = await openInItem(ctx.root, rel, "directory", async ({ handle, realPath }) => {
        if (isProtected(await handle.stat({ bigint: true }), ctx.folders)) return null;
        const at = CONFINEMENT_RULE === "linux" ? `/proc/self/fd/${handle.fd}` : realPath;
        // Bun gives no type of an entry with `encoding: "buffer"`: the confined open of each child gives it.
        return { names: await readdir(at, { encoding: "buffer" }), at: realPath };
    });
    if (listed.isErr()) return { kind: "unreadable" };
    switch (listed.value.kind) {
        case "ok":
            if (listed.value.value === null) return { kind: "protected" };
            return { kind: "listed", ...listed.value.value };
        case "out_of_scope":
            // It was a folder a moment before, thus it or a folder above it became a link. The next pass sees which.
            return { kind: "unreadable" };
        case "not_found":
            return { kind: "went" };
        default: {
            const exhaustive: never = listed.value;
            throw new Error(`unhandled confined outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** An entry that the walk leaves out, with the reason and the path that the report gives. */
type Skip = { readonly kind: "skip"; readonly key: Buffer; readonly name: string; readonly reason: PassReason; readonly path: string };

/** An entry that went after its listing. No file is at its path, but the file can be at a place that the walk read before. */
type Went = { readonly kind: "went"; readonly path: string };

/** Classify one name of a listing by a confined open. */
async function childOf(ctx: WalkContext, rel: string, name: Buffer, listedAt: string): Promise<Child | Skip | Went> {
    const text = (() => {
        try {
            return STRICT_UTF8.decode(name);
        } catch {
            return null;
        }
    })();
    const below = (segment: string): string => (rel === "" ? segment : `${rel}/${segment}`);
    if (text === null) return { kind: "skip", key: name, name: "", reason: "name", path: recordRel(ctx, below(name.toString("utf8"))) };
    const childRel = below(text);
    const record = recordRel(ctx, childRel);
    const skip = (reason: PassReason, path: string): Skip => ({ kind: "skip", key: name, name: text, reason, path });
    const keep: Child = { key: name, name: text, kind: "keep", rel: record, owner: ctx.item.item.entry };
    // The confined open also refuses an entry below a folder that became a link. Only a target proves that the entry is one.
    const linkAt = (path: string): Promise<Skip | Child> =>
        readlink(path).then(
            (target) => skip("link", `${record} -> ${target}`),
            () => keep,
        );
    if (isHiddenBelow(text, true)) return skip("dot", record);
    if (breaksPathRule(record)) return skip("path_rule", record);
    if (NO_O_NOFOLLOW) {
        // Node has no `O_NOFOLLOW` on win32, thus `openBelow` follows an internal junction or symlink without this check.
        const entryPath = join(listedAt, text);
        const entryFacts = await lstat(entryPath).then(
            (facts) => ({ ok: true as const, facts }),
            (cause: unknown) => ({ ok: false as const, code: errnoCode(cause) }),
        );
        if (!entryFacts.ok) return entryFacts.code === "ENOENT" ? { kind: "went", path: record } : keep;
        if (entryFacts.facts.isSymbolicLink()) return linkAt(entryPath);
    }
    const opened = await openInItem(ctx.root, childRel, "any", async ({ handle }) => {
        const facts = await handle.stat({ bigint: true });
        return facts.isDirectory() ? null : facts;
    });
    if (opened.isErr()) return keep;
    switch (opened.value.kind) {
        case "ok": {
            const facts = opened.value.value;
            if (facts === null) {
                if (isHiddenBelow(text, false)) return skip("dot", record);
                if (isIgnoredWalkDir(text, process.platform)) return skip("noise", record);
                return { key: Buffer.concat([name, SLASH]), name: text, kind: "folder", rel: childRel };
            }
            if (quarantineReason(childRel) !== undefined) return skip("quarantined", record);
            return {
                key: name,
                name: text,
                kind: "file",
                rel: record,
                tag: versionTag(facts),
                size: Number(facts.size),
                dev: facts.dev,
                ino: facts.ino,
                identity: lastingIdentityOf(facts),
                item: ctx.item,
            };
        }
        case "out_of_scope":
            return linkAt(join(listedAt, text));
        case "not_found":
            // A named pipe, a socket, or a device fails the type check of the open.
            return lstat(join(listedAt, text)).then(
                (facts) => (facts.isFile() || facts.isDirectory() || facts.isSymbolicLink() ? keep : skip("special", record)),
                (cause: unknown) => (errnoCode(cause) === "ENOENT" ? { kind: "went", path: record } : keep),
            );
        default: {
            const exhaustive: never = opened.value;
            throw new Error(`unhandled confined outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * Keep one name of each fold in a folder (decision 3): two names that differ only in case or in the Unicode form share one
 * staged file on APFS and NTFS. The name that the staged tree holds stays, else the first in byte order, and each other
 * name is a `case_clash` skip. Thus a later name of the same fold never replaces a staged name.
 */
async function dropFoldClashes(ctx: WalkContext, rel: string, children: (Child | Skip)[]): Promise<(Child | Skip)[]> {
    const byFold = new Map<string, (Child | Skip)[]>();
    for (const child of children) {
        if (child.kind === "skip") continue;
        const fold = foldEntry(child.name);
        const group = byFold.get(fold);
        if (group === undefined) byFold.set(fold, [child]);
        else group.push(child);
    }
    const clashes = [...byFold.values()].filter((group) => group.length > 1);
    if (clashes.length === 0) return children;
    const pathOf = (child: Child | Skip): string => recordRel(ctx, rel === "" ? child.name : `${rel}/${child.name}`);
    // Only a folder with a clash reads its staged names: the exact names, because a lookup of a name with no regard to case finds either.
    const listed = await namesIn(join(ctx.filesDir, recordRel(ctx, rel)));
    if (listed === null) {
        // No name of the clash can lose: the one that it would take the place of can be the staged one.
        const unsure = new Set<Child | Skip>(clashes.flat());
        return children.map((child) =>
            unsure.has(child) ? { kind: "keep", key: child.key, name: child.name, rel: pathOf(child), owner: ctx.item.item.entry } : child,
        );
    }
    const stagedNames = new Set(listed);
    const losers = new Set<Child | Skip>();
    for (const group of clashes) {
        group.sort((a, b) => Buffer.compare(a.key, b.key));
        const keep = group.find((child) => stagedNames.has(child.name)) ?? group[0];
        for (const child of group) if (child !== keep) losers.add(child);
    }
    return children.map((child) => (losers.has(child) ? { kind: "skip", key: child.key, name: child.name, reason: "case_clash", path: pathOf(child) } : child));
}

/** The names in a folder of the staged tree: none when it is absent, and `null` when it does not read. */
function namesIn(folder: string): Promise<string[] | null> {
    return readdir(folder).catch((cause: unknown) => (errnoCode(cause) === "ENOENT" ? [] : null));
}

/**
 * The children of a listing in the byte order of their keys, which gives the paths in the order of `COLLATE "C"`. The
 * listing proves the folder, and each of its names then needs its own proof.
 * The opens run at one time, and the report takes the skips and the unreadable entries in that order, thus a report
 * of one tree is the same at each pass.
 */
async function childrenOf(ctx: WalkContext, rel: string, listing: Extract<Listing, { kind: "listed" }>): Promise<Child[]> {
    ctx.item.owed += listing.names.length - 1;
    const classified = await Promise.all(listing.names.map((name) => ctx.opens.add(() => childOf(ctx, rel, name, listing.at))));
    const present = classified.filter((child) => child.kind !== "went");
    for (const child of classified) if (child.kind === "went") ctx.report.doubt(child.path);
    const sorted = (await dropFoldClashes(ctx, rel, present)).sort((a, b) => Buffer.compare(a.key, b.key));
    const children: Child[] = [];
    for (const child of sorted) {
        if (child.kind === "skip") ctx.report.leaveOut(child.reason, child.path, ctx.item);
        else {
            if (child.kind === "keep") ctx.report.leaveOut("unreadable", child.rel, ctx.item);
            children.push(child);
        }
    }
    return children;
}

/**
 * The depth-first walk of the children of one folder. The file `data.csv` comes before the files of the folder
 * `data`, because the key of the folder is `data/` and `.` (0x2E) is below `/` (0x2F). The walk holds one sorted
 * listing for each level of the tree.
 */
async function* walkChildren(ctx: WalkContext, children: readonly Child[]): AsyncGenerator<WalkEvent> {
    for (const child of children) {
        if (child.kind !== "folder") {
            yield child;
            continue;
        }
        const listing = await listFolder(ctx, child.rel);
        const rel = recordRel(ctx, child.rel);
        switch (listing.kind) {
            case "listed":
                yield* walkChildren(ctx, await childrenOf(ctx, child.rel, listing));
                break;
            case "protected":
                ctx.report.leaveOut("protected", rel, ctx.item);
                break;
            case "went":
                ctx.report.doubt(rel);
                break;
            case "unreadable":
                ctx.report.leaveOut("unreadable", rel, ctx.item);
                yield { kind: "keep", rel, owner: ctx.item.item.entry };
                break;
            default: {
                const exhaustive: never = listing;
                throw new Error(`unhandled listing: ${JSON.stringify(exhaustive)}`);
            }
        }
    }
}

class RecordCursor {
    private page: StagedFileRecord[] = [];
    private index = 0;
    private after: string | null = null;
    private last = false;

    constructor(
        private readonly records: SourceRecords,
        private readonly sourceId: string,
    ) {}

    peek(): Result<StagedFileRecord | null, DbError> {
        const current = this.page[this.index];
        if (current !== undefined) return ok(current);
        if (this.last) return ok(null);
        const next = this.records.page(this.sourceId, this.after);
        if (next.isErr()) return err(next.error);
        this.page = next.value;
        this.index = 0;
        this.last = next.value.length < STAGED_FILE_PAGE;
        this.after = next.value.at(-1)?.path ?? this.after;
        return ok(this.page[0] ?? null);
    }

    advance(): void {
        this.index += 1;
    }
}

/**
 * The paths of the entries that the walk could not read, and of the unreachable items, mapped to their owning item
 * entry so completed-item eviction pins the owner while any kept record remains unsettled.
 */
class KeptPaths {
    private readonly paths = new Map<string, string>();

    add(path: string, ownerEntry: string): void {
        this.paths.set(path, ownerEntry);
    }

    owners(): Iterable<string> {
        return this.paths.values();
    }

    covers(recordPath: string): boolean {
        let covered = false;
        for (const path of this.paths.keys()) {
            if (recordPath === path || recordPath.startsWith(`${path}/`)) covered = true;
            else if (compareBytes(recordPath, `${path}/`) > 0) this.paths.delete(path);
        }
        return covered;
    }
}

/** A file to stage: its record path, if it has a record, the hash of that record, and its item. */
type StageEntry = { readonly rel: string; readonly hasRecord: boolean; readonly oldHash: string | null; readonly item: ItemRun };

/** A record whose bytes are true and whose identity is not: some drives give a file another inode after they connect again. */
type Reidentified = { readonly file: StagedFile; readonly item: ItemRun };

/** A change of a staged file: the stage of a file that changed or appeared, its new identity, or the removal of a file that went. */
type Batch = { stage: StageEntry[]; identify: Reidentified[]; remove: { path: string; hadHash: boolean }[] };

/** What the stage of one file did. */
type StageResult =
    | { kind: "staged"; file: StagedFile; copied: boolean }
    /** The staged entry is the file of the person (a link), and only its tag changed or its bytes changed in place. */
    | { kind: "in_place"; file: StagedFile; sameHash: boolean }
    /** The staged entry is not the file of the person any more: the stage goes the way of a new file. */
    | { kind: "replace" }
    /** The file changed during its stage, or the link named another inode. */
    | { kind: "unstable" }
    /** A staged file or folder of another kind holds the place of the file, or the file in its place is in use. A later stage can free it. */
    | { kind: "blocked" }
    /** A remove of the item came first: the pass published nothing. */
    | { kind: "item_removed" }
    | { kind: "gone" }
    | { kind: "unreadable" }
    | { kind: "link" }
    /** The file needs a copy, and its item has no consent to one. */
    | { kind: "uncopied" }
    | { kind: "copy_failed"; cause: unknown };

type PassRun = {
    readonly sourceId: string;
    readonly opts: PassOpts;
    readonly report: ReportBuilder;
    readonly filesDir: string;
    readonly stagingDir: string;
    readonly trashDir: string;
    readonly outcomeSpool: string;
    readonly tombstoneSpool: string;
    readonly refusedSpool: string;
    currentItemEntry: string | null;
    marked: boolean;
    retagged: boolean;
    blocked: boolean;
    sawUnreachable: boolean;
    stagedBytes: number;
};

/** The part of a pass that the stage of a file uses. */
type StageRun = Pick<PassRun, "sourceId" | "filesDir" | "stagingDir"> & { readonly opts: Pick<PassOpts, "publish" | "link"> };

/** Set the pending mark before the first change of a record or a staged file. `false`: the source row is gone. */
function ensureMarked(run: PassRun): Result<boolean, PassError> {
    if (run.marked) return ok(true);
    const marked = markProfilePending(run.sourceId);
    if (marked.isErr()) return err({ type: "store_failed", cause: marked.error });
    run.marked = marked.value > 0;
    return ok(run.marked);
}

/** Make each folder from the first absent folder down to `folder`, with the mode `0755`, which a umask can narrow. */
async function makeFolders(folder: string): Promise<void> {
    const first = await mkdir(folder, { recursive: true });
    if (first === undefined || process.platform === "win32") return;
    for (let current = folder; current.length >= first.length; current = dirname(current)) await chmod(current, 0o755);
}

async function removeStaged(filesDir: string, rel: string): Promise<void> {
    const path = join(filesDir, rel);
    await rm(path, { recursive: true, force: true });
    for (let folder = dirname(path); folder !== filesDir && dirname(folder) !== folder; folder = dirname(folder)) {
        try {
            await rmdir(folder);
        } catch {
            return;
        }
    }
}

/**
 * Move `files/{entry}` of a source to `.trash/` under the publish lock: a removed or a refused item leaves the staged tree
 * in one rename, before its records go. Gives `false` when the rename failed and the entry stays.
 */
export async function trashEntry(sourcesDir: string, sourceId: string, entry: string, publish: PublishLock): Promise<boolean> {
    const root = join(sourcesDir, sourceId);
    const from = join(root, "files", entry);
    return publish(sourceId, async () => {
        // Only an absent entry has nothing to move: each other error of the `lstat` keeps the entry, and the caller stops.
        const present = await lstat(from).then(
            () => true,
            (cause: unknown) => (errnoCode(cause) === "ENOENT" ? false : null),
        );
        if (present === false) return true;
        if (present === null) return false;
        try {
            await mkdir(join(root, ".trash"), { recursive: true });
            await rename(from, join(root, ".trash", randomUUIDv7()));
            // Under C40 a file item stages at `files/{mountDir}/{fileName}`; remove the mount dir once its last file leaves.
            const filesRoot = join(root, "files");
            if (dirname(from) !== filesRoot) await rmdir(dirname(from)).catch(() => undefined);
            return true;
        } catch (cause) {
            getLogger("sources").warn({ err: cause, sourceId, entry }, "the staged files of a removed item were not moved to the trash");
            return false;
        }
    });
}

/** True when the open file and its path still name the file of `baseline` with the same bytes. */
async function unchangedSince(handle: FileHandle, realPath: string, baseline: BigIntStats): Promise<boolean> {
    const after = await handle.stat({ bigint: true });
    const atPath = await lstat(realPath, { bigint: true }).catch(() => null);
    return sameFile(baseline, after) && atPath !== null && sameFile(baseline, atPath);
}

/** A staged temp file in `.staging/` ready to rename into `files/` under one batch publish lock. */
type PreparedFile = {
    readonly entry: StageEntry;
    readonly temp: string;
    /** The facts of the inode of `temp` before its rename. */
    readonly before: BigIntStats;
} & ({ readonly kind: "link" } | { readonly kind: "copy"; readonly file: StagedFile });

type PrepareResult = { readonly kind: "prepared"; readonly prepared: PreparedFile } | StageResult;

/**
 * Publish a batch of prepared temp files under ONE publish lock and ONE `listLiveItemIds` query for the distinct item
 * ids of the batch. Returns already-finalized results (copies, removed items, blocked/failed renames) and the published
 * links whose post-rename baseline and hash run next.
 */
async function publishBatch(
    run: StageRun,
    prepared: readonly PreparedFile[],
): Promise<Result<{ results: { entry: StageEntry; result: StageResult }[]; publishedLinks: Extract<PreparedFile, { kind: "link" }>[] }, PassError>> {
    const results: { entry: StageEntry; result: StageResult }[] = [];
    const publishedLinks: Extract<PreparedFile, { kind: "link" }>[] = [];
    const toRemove: string[] = [];
    if (prepared.length === 0) return ok({ results, publishedLinks });

    const distinctItemIds = [...new Set(prepared.map((p) => p.entry.item.item.id))];
    try {
        const storeError = await run.opts.publish<DbError | null>(run.sourceId, async () => {
            const live = listLiveItemIds(distinctItemIds);
            if (live.isErr()) {
                for (const p of prepared) toRemove.push(p.temp);
                return live.error;
            }
            const madeDirs = new Set<string>();
            for (const p of prepared) {
                if (!live.value.has(p.entry.item.item.id)) {
                    toRemove.push(p.temp);
                    results.push({ entry: p.entry, result: { kind: "item_removed" } });
                    continue;
                }
                const target = join(run.filesDir, p.entry.rel);
                const dir = dirname(target);
                try {
                    if (!madeDirs.has(dir)) {
                        await makeFolders(dir);
                        madeDirs.add(dir);
                    }
                    await rename(p.temp, target);
                } catch (cause) {
                    toRemove.push(p.temp);
                    const code = errnoCode(cause);
                    // `EBUSY` and `EPERM`: on win32 a rename onto a staged file that another process holds fails.
                    if (code === "EISDIR" || code === "ENOTDIR" || code === "ENOTEMPTY" || code === "EEXIST" || code === "EBUSY" || code === "EPERM") {
                        results.push({ entry: p.entry, result: { kind: "blocked" } });
                    } else {
                        results.push({ entry: p.entry, result: { kind: "copy_failed", cause } });
                    }
                    continue;
                }
                if (p.kind === "copy") results.push({ entry: p.entry, result: { kind: "staged", copied: true, file: p.file } });
                else publishedLinks.push(p);
            }
            return null;
        });
        if (storeError !== null) return err({ type: "store_failed", cause: storeError });
    } finally {
        await Promise.all(toRemove.map((temp) => rm(temp, { force: true })));
    }
    return ok({ results, publishedLinks });
}

/**
 * The same-inode stage of decision 5, step 3: the staged entry is the file of the person (a link), thus an edit in place
 * or a new change time changes no staged entry. Hash the descriptor up to the size of its `fstat`, then read the `fstat`
 * again. `replace`: the staged entry is another inode now.
 */
async function stageInPlace(handle: FileHandle, realPath: string, run: PassRun, entry: StageEntry): Promise<StageResult> {
    const before = await handle.stat({ bigint: true });
    const staged = await lstat(join(run.filesDir, entry.rel), { bigint: true }).catch(() => null);
    if (staged === null || staged.dev !== before.dev || staged.ino !== before.ino) return { kind: "replace" };
    const hashed = await hashDescriptor(handle, Number(before.size));
    if (hashed.isErr()) return { kind: "copy_failed", cause: hashed.error.cause };
    if (hashed.value.size !== Number(before.size) || !(await unchangedSince(handle, realPath, before))) return { kind: "unstable" };
    const file = recordOf(entry.rel, before, hashed.value.sha256);
    return { kind: "in_place", file, sameHash: hashed.value.sha256 === entry.oldHash };
}

/**
 * Prepare one new file in `.staging/` (decision 5, steps 5 to 6): link the path of the open file into `.staging/` and
 * prove that the link is the inode of the descriptor, or copy from the descriptor when a link is impossible. Publishing
 * into `files/` runs for the whole batch under one lock hold in {@link publishBatch}.
 */
async function prepareNew(handle: FileHandle, realPath: string, run: StageRun, entry: StageEntry): Promise<PrepareResult> {
    const before = await handle.stat({ bigint: true });
    const temp = join(run.stagingDir, randomUUIDv7());
    // On win32 the read-only attribute belongs to the file, thus a link carries it, and Windows refuses the remove and the replace of the entry.
    const readOnlyOnWin32 = process.platform === "win32" && (before.mode & 0o200n) === 0n;
    let linked = false;
    if (!readOnlyOnWin32) {
        try {
            await run.opts.link(realPath, temp);
            linked = true;
        } catch (cause) {
            if (!COPY_ON_LINK_ERRORS.has(errnoCode(cause) ?? "")) return { kind: "copy_failed", cause };
        }
    }
    if (!linked && !entry.item.item.copyAllowed) return { kind: "uncopied" };
    if (linked) {
        // A writer that swapped a folder above the file between the open and the link gives another inode.
        const made = await lstat(temp, { bigint: true }).catch(() => null);
        if (made === null || made.dev !== before.dev || made.ino !== before.ino) {
            await rm(temp, { force: true });
            return { kind: "unstable" };
        }
        return { kind: "prepared", prepared: { kind: "link", entry, temp, before } };
    }
    const copied = await copyFromDescriptor(handle, Number(before.size), temp);
    if (copied.isErr()) return { kind: "copy_failed", cause: copied.error.cause };
    if (copied.value.size !== Number(before.size) || !(await unchangedSince(handle, realPath, before))) {
        await rm(temp, { force: true });
        return { kind: "unstable" };
    }
    if (process.platform !== "win32") await chmod(temp, 0o444);
    const made = await lstat(temp, { bigint: true }).catch(() => null);
    if (made === null) return { kind: "unstable" };
    const file = recordOf(entry.rel, before, copied.value.sha256);
    return { kind: "prepared", prepared: { kind: "copy", entry, temp, before: made, file } };
}

/** Open the file of `entry` by the confinement rule (rejecting links via `lstat` on platforms without `O_NOFOLLOW`) and run `use`. */
async function openItemFile<T extends StageResult | PrepareResult>(entry: StageEntry, use: (opened: OpenedBelow) => Promise<T>): Promise<T | StageResult> {
    if (NO_O_NOFOLLOW) {
        const entryFacts = await lstat(join(entry.item.openRoot, entry.item.openRel(entry.rel))).catch(() => null);
        if (entryFacts?.isSymbolicLink()) return { kind: "link" };
    }
    const opened = await openInItem(entry.item.openRoot, entry.item.openRel(entry.rel), "file", use);
    if (opened.isErr()) return { kind: "unreadable" };
    switch (opened.value.kind) {
        case "ok":
            return opened.value.value;
        case "out_of_scope":
            return { kind: "link" };
        case "not_found":
            return { kind: "gone" };
        default: {
            const exhaustive: never = opened.value;
            throw new Error(`unhandled confined outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * Hash a linked file after its link and rename into `files/` (decision 5, step 7): take the post-rename `fstat` as the
 * baseline of the hash and the tag, prove the inode still matches the link, and confirm the file did not change during
 * the hash. A published link stays when the file changed during the hash: its record keeps no hash, and the pass tries again.
 */
function hashPublishedLink(p: Extract<PreparedFile, { kind: "link" }>): Promise<StageResult> {
    return openItemFile(p.entry, async ({ handle, realPath }): Promise<StageResult> => {
        const baseline = await handle.stat({ bigint: true });
        if (baseline.dev !== p.before.dev || baseline.ino !== p.before.ino) return { kind: "unstable" };
        const hashed = await hashDescriptor(handle, Number(baseline.size));
        if (hashed.isErr()) return { kind: "copy_failed", cause: hashed.error.cause };
        if (hashed.value.size !== Number(baseline.size) || !(await unchangedSince(handle, realPath, baseline))) return { kind: "unstable" };
        return { kind: "staged", copied: false, file: recordOf(p.entry.rel, baseline, hashed.value.sha256) };
    });
}

/** Apply a batch of changes: in-place hashes first, then mark, clear hashes, removals, prepare, one publish lock, post-rename link hashes, and writes. */
async function applyBatch(run: PassRun, batch: Batch, last: boolean): Promise<Result<StageEntry[] | null, PassError>> {
    if (batch.stage.length === 0 && batch.remove.length === 0 && batch.identify.length === 0) return ok([]);
    const { records } = run.opts;
    const storeFailed = (cause: DbError): Result<never, PassError> => err({ type: "store_failed", cause });
    const copies = new PQueue({ concurrency: COPY_WIDTH });

    const inPlace = batch.stage.filter((entry) => entry.oldHash !== null);
    const placed = await Promise.all(
        inPlace.map((entry) =>
            copies.add(async () => ({ entry, result: await openItemFile(entry, ({ handle, realPath }) => stageInPlace(handle, realPath, run, entry)) })),
        ),
    );
    const unchangedBytes: Reidentified[] = [...batch.identify];
    const changedInPlace: Reidentified[] = [];
    const replace = batch.stage.filter((entry) => entry.oldHash === null);
    const clearOnly: string[] = [];
    const results: { entry: StageEntry; result: StageResult }[] = [];
    for (const { entry, result } of placed) {
        if (result.kind === "in_place") (result.sameHash ? unchangedBytes : changedInPlace).push({ file: result.file, item: entry.item });
        else if (result.kind === "replace") replace.push(entry);
        else if (result.kind === "unstable") clearOnly.push(entry.rel);
        else results.push({ entry, result });
    }
    // An equal hash: only the tag changed (a link, an unlink of another name), thus no profile is marked.
    if (unchangedBytes.length > 0) {
        // A new identity is a change too: files that exchanged their inodes are in two batches, and the pass can stop between them.
        const doubted = markRecordsNotWhole(run.sourceId);
        if (doubted.isErr()) return storeFailed(doubted.error);
        const written = records.write(
            run.sourceId,
            unchangedBytes.map(({ file }) => file),
        );
        if (written.isErr()) return storeFailed(written.error);
        run.retagged = true;
        for (const { file, item } of unchangedBytes) {
            item.owed -= 1;
            run.report.counts.unchanged += 1;
            run.report.staged(file.path, file.sizeBytes);
            run.stagedBytes += file.sizeBytes;
        }
    }

    const again: StageEntry[] = [];
    const changes = changedInPlace.length + replace.length + clearOnly.length + batch.remove.length + results.length;
    if (changes === 0) return ok(again);
    const marked = ensureMarked(run);
    if (marked.isErr()) return err(marked.error);
    if (!marked.value) return ok(null);

    // A file whose stage in place failed, vanished, or turned into a link has no proven bytes: clear its hash before unlinking.
    const unproven = results.filter(
        ({ result }) =>
            result.kind === "unreadable" || result.kind === "copy_failed" || result.kind === "blocked" || result.kind === "gone" || result.kind === "link",
    );
    // A record that has no hash already can still name the file that its new entry replaces.
    const clear = [...replace.filter((entry) => entry.hasRecord).map((entry) => entry.rel), ...unproven.map(({ entry }) => entry.rel), ...clearOnly];
    if (clear.length > 0) {
        const cleared = records.clear(run.sourceId, clear);
        if (cleared.isErr()) return storeFailed(cleared.error);
    }
    for (const rel of clearOnly) {
        const entry = inPlace.find((candidate) => candidate.rel === rel);
        if (entry !== undefined) results.push({ entry: { ...entry, oldHash: null }, result: { kind: "unstable" } });
    }
    if (batch.remove.length > 0) {
        // The lock holds back the publish of a download. Thus a removed path is not one that a download gave after the listing.
        const removed = await run.opts.publish(run.sourceId, async (): Promise<Result<number, DbError>> => {
            const went = batch.remove.filter((entry) => !run.opts.arrived(entry.path));
            const hashed = went.filter((entry) => entry.hadHash).map((entry) => entry.path);
            const cleared = hashed.length === 0 ? ok(undefined) : records.clear(run.sourceId, hashed);
            if (cleared.isErr()) return err(cleared.error);
            for (const entry of went) await removeStaged(run.filesDir, entry.path);
            const paths = went.map((entry) => entry.path);
            return paths.length === 0 ? ok(0) : records.remove(run.sourceId, paths).map(() => went.length);
        });
        if (removed.isErr()) return storeFailed(removed.error);
        run.report.counts.removed += removed.value;
    }

    const prepOutcomes = await Promise.all(
        replace.map((entry) =>
            copies.add(async () => ({
                entry: { ...entry, oldHash: null },
                outcome: await openItemFile(entry, ({ handle, realPath }) => prepareNew(handle, realPath, run, entry)),
            })),
        ),
    );
    const prepared: PreparedFile[] = [];
    for (const { entry, outcome } of prepOutcomes) {
        if (outcome.kind === "prepared") prepared.push({ ...outcome.prepared, entry });
        else results.push({ entry, result: outcome });
    }
    const published = await publishBatch(run, prepared);
    if (published.isErr()) return err(published.error);
    results.push(...published.value.results);
    const hashedLinks = await Promise.all(
        published.value.publishedLinks.map((p) => copies.add(async () => ({ entry: p.entry, result: await hashPublishedLink(p) }))),
    );
    const staged = [...changedInPlace];
    const went: string[] = [];
    for (const { entry, result } of [...results, ...hashedLinks]) {
        const rel = entry.rel;
        switch (result.kind) {
            case "staged":
                staged.push({ file: result.file, item: entry.item });
                if (result.copied) {
                    run.report.counts.copied += 1;
                    run.report.counts.copiedBytes += result.file.sizeBytes;
                }
                break;
            case "in_place":
                staged.push({ file: result.file, item: entry.item });
                break;
            case "replace":
            case "unstable":
                if (last) run.report.leaveOut("unstable", rel, entry.item);
                else again.push(entry);
                break;
            case "blocked":
                if (!last) {
                    again.push(entry);
                    break;
                }
                getLogger("sources").warn(
                    { sourceId: run.sourceId, path: rel },
                    "a staged entry of another kind, or a file in use, holds the place of a source file",
                );
                run.report.leaveOut("copy_failed", rel, entry.item);
                break;
            case "item_removed":
                run.report.doubt(rel);
                break;
            case "gone":
                run.report.doubt(rel);
                went.push(rel);
                break;
            case "link":
                // The walk saw a file here, thus that file moved during the pass.
                run.report.add("link", rel);
                run.report.doubt(rel);
                went.push(rel);
                break;
            case "unreadable":
                // The record keeps no hash: the bytes under it can be of an earlier version than the source.
                run.report.leaveOut("unreadable", rel, entry.item);
                break;
            case "uncopied":
                run.report.leaveOut("uncopied", rel, entry.item);
                break;
            case "copy_failed":
                getLogger("sources").warn({ err: result.cause, sourceId: run.sourceId, path: rel }, "the stage of a source file failed");
                run.report.leaveOut("copy_failed", rel, entry.item);
                break;
            default: {
                const exhaustive: never = result;
                throw new Error(`unhandled stage result: ${JSON.stringify(exhaustive)}`);
            }
        }
    }
    if (staged.length > 0) {
        const written = records.write(
            run.sourceId,
            staged.map(({ file }) => file),
        );
        if (written.isErr()) return storeFailed(written.error);
        run.report.counts.staged += staged.length;
        for (const { file, item } of staged) {
            item.owed -= 1;
            run.report.staged(file.path, file.sizeBytes);
            run.stagedBytes += file.sizeBytes;
        }
    }
    if (went.length > 0) {
        for (const rel of went) await removeStaged(run.filesDir, rel);
        const removed = records.remove(run.sourceId, went);
        if (removed.isErr()) return storeFailed(removed.error);
    }
    return ok(again);
}

/** Make the root of the source, `files/` when it is absent, and an empty `stagingDir`. */
async function prepareRoot(
    sourcesDir: string,
    root: string,
    stagingDir = join(root, ".staging"),
): Promise<Result<{ filesDir: string; stagingDir: string; trashDir: string }, PassError>> {
    const filesDir = join(root, "files");
    const trashDir = join(root, ".trash");
    const posix = process.platform !== "win32";
    try {
        // `mkdir` gives its mode only to a folder that it makes, thus each mode is set again: an earlier folder or a
        // umask can be wider or narrower.
        await mkdir(sourcesDir, { recursive: true, mode: 0o700 });
        if (posix) await chmod(sourcesDir, 0o700);
        await mkdir(root, { recursive: true, mode: 0o700 });
        if (posix) await chmod(root, 0o700);
        await mkdir(filesDir, { recursive: true });
        if (posix) await chmod(filesDir, 0o755);
        // A partial stage of an earlier stop does not stay.
        await rm(stagingDir, { recursive: true, force: true });
        await mkdir(stagingDir, { recursive: true, mode: 0o700 });
        return ok({ filesDir, stagingDir, trashDir });
    } catch (cause) {
        return err({ type: "io_failed", op: "prepareRoot", cause });
    }
}

/** Where a pass finds an item, or why it cannot stage it. */
type Reach =
    | { kind: "refused"; rule: SourceRule }
    | { kind: "unreachable"; reason: UnreachableReason }
    | { kind: "folder"; root: string }
    /** A file item: the real path of its folder, and the name of the file in it. */
    | { kind: "file"; parent: string; name: string }
    /** A file item whose file went from a folder that holds other entries: a proof that it is not there. */
    | { kind: "file_gone" };

function unreachableOf(cause: unknown): Reach {
    return { kind: "unreachable", reason: errnoCode(cause) === "ENOENT" ? "absent" : "unreadable" };
}

/**
 * Find an item: a path that is absent or cannot be read (also `ESTALE` and `EIO`) is not reachable, and keeps its staged
 * files. A file item lost its file only when its folder lists other entries and not this one. Each other item passes the
 * source rules first.
 */
async function reachOf(item: WalkItem, folders: ProtectedFolders): Promise<Reach> {
    let isFolder: boolean;
    try {
        isFolder = (await stat(item.path)).isDirectory();
    } catch (cause) {
        if (item.isDir || errnoCode(cause) !== "ENOENT") return unreachableOf(cause);
        try {
            const siblings = await readdir(dirname(item.path));
            if (siblings.length === 0) return { kind: "unreachable", reason: "empty" };
            return siblings.includes(basename(item.path)) ? { kind: "unreachable", reason: "unreadable" } : { kind: "file_gone" };
        } catch (folderCause) {
            return unreachableOf(folderCause);
        }
    }
    if (isFolder !== item.isDir) return { kind: "unreachable", reason: "kind_changed" };
    const checked = await checkSourcePath({ given: item.path, agentBase: null }, folders);
    if (checked.isErr()) return checked.error === "unresolved" ? { kind: "unreachable", reason: "unreadable" } : { kind: "refused", rule: checked.error };
    const realPath = checked.value.realPath;
    if (checked.value.isFolder !== item.isDir) return { kind: "unreachable", reason: "kind_changed" };
    return item.isDir ? { kind: "folder", root: realPath } : { kind: "file", parent: dirname(realPath), name: basename(realPath) };
}

/** The counts of a report, read back. Another build of the data root can name a count that this build does not know. */
export const passCountsSchema = z.record(z.string(), z.number());

/** The part of a report that the next pass reads: the file count, its total. */
const fileCountSchema = z.object({ counts: z.object({ files: z.number() }) });

/** The file count of the last pass, from its report, or `null` before the first pass. */
function lastFileCount(reportJson: string | null): number | null {
    return reportJson === null ? null : (JSON.parseWith(reportJson, fileCountSchema)?.counts.files ?? null);
}

/** Whether a place is not proven now that was proven in the last pass, or that the last pass did not know. `null`: not each place is known. */
function losesSight(now: readonly string[] | null, last: readonly string[] | null): boolean {
    const known = new Set(last);
    return now === null || now.some((place) => !known.has(place));
}

/** An outcome with no file, in the state `state`. */
function emptyOutcome(itemId: string): ItemPassOutcome {
    return { itemId, state: "staged", rule: null, reason: null, stagedFiles: 0, stagedBytes: 0, skippedFiles: 0, refusedFiles: 0, uncopiedFiles: 0 };
}

/** False only when `files/{entry}` holds nothing: an empty folder of a folder item then is no disk that is not mounted. */
async function hasStaged(filesDir: string, entry: string): Promise<boolean> {
    const names = await namesIn(join(filesDir, entry));
    return names === null || names.length > 0;
}

async function* walkItems(run: PassRun, folders: ProtectedFolders, stop: { error: PassError | null }, onItemDone: () => void): AsyncGenerator<WalkEvent> {
    const opens = new PQueue({ concurrency: LIST_WIDTH });
    try {
        for (let after = ""; ;) {
            const page = listItemsOfSource(run.sourceId, after, PASS_PAGE_SIZE);
            if (page.isErr()) {
                stop.error = { type: "store_failed", cause: page.error };
                return;
            }
            for (const item of page.value) {
                run.currentItemEntry = item.entry;
                const reach = await reachOf(item, folders);
                const outcome = emptyOutcome(item.id);
                const itemRun: ItemRun = {
                    item,
                    outcome,
                    owed: 1,
                    openRoot: reach.kind === "folder" ? reach.root : reach.kind === "file" ? reach.parent : "",
                    openRel: (rel) => (reach.kind === "file" ? reach.name : rel.slice(item.entry.length + 1)),
                };
                run.report.items.set(item.entry, itemRun);
                const unreachable = (reason: UnreachableReason): WalkEvent => {
                    run.sawUnreachable = true;
                    Object.assign(outcome, { state: "unreachable", reason });
                    run.report.doubt(item.entry);
                    return { kind: "keep", rel: item.entry, owner: item.entry };
                };
                switch (reach.kind) {
                    case "refused":
                        Object.assign(outcome, { state: "refused", rule: reach.rule });
                        run.report.doubt(item.entry);
                        yield { kind: "refused", rel: item.walkKey, entry: item.entry };
                        break;
                    case "unreachable":
                        yield unreachable(reach.reason);
                        break;
                    case "file_gone":
                        itemRun.owed -= 1;
                        break;
                    case "file": {
                        const ctx: WalkContext = { root: reach.parent, item: itemRun, folders, report: run.report, opens, filesDir: run.filesDir };
                        const children = await childrenOf(ctx, "", { kind: "listed", names: [Buffer.from(reach.name)], at: reach.parent });
                        for (const child of children) if (child.kind !== "folder") yield { ...child, rel: item.entry };
                        break;
                    }
                    case "folder": {
                        const ctx: WalkContext = { root: reach.root, item: itemRun, folders, report: run.report, opens, filesDir: run.filesDir };
                        const listing = await listFolder(ctx, "");
                        switch (listing.kind) {
                            case "listed":
                                if (listing.names.length === 0 && (await hasStaged(run.filesDir, item.entry))) yield unreachable("empty");
                                else yield* walkChildren(ctx, await childrenOf(ctx, "", listing));
                                break;
                            case "went":
                                yield unreachable("absent");
                                break;
                            // The rules passed the folder a moment before, thus it became protected during the pass, and the next one refuses it.
                            case "protected":
                            case "unreadable":
                                yield unreachable("unreadable");
                                break;
                            default: {
                                const exhaustive: never = listing;
                                throw new Error(`unhandled listing: ${JSON.stringify(exhaustive)}`);
                            }
                        }
                        break;
                    }
                    default: {
                        const exhaustive: never = reach;
                        throw new Error(`unhandled reach: ${JSON.stringify(exhaustive)}`);
                    }
                }
                // Evict completed items at every item boundary (including empty folders and gone files that yield no event).
                run.currentItemEntry = null;
                onItemDone();
            }
            if (page.value.length < PASS_PAGE_SIZE) return;
            after = page.value.at(-1)?.walkKey ?? after;
        }
    } finally {
        run.currentItemEntry = null;
    }
}

async function trashTombstones(run: PassRun): Promise<Result<{ count: number; kept: string[] }, PassError>> {
    let count = 0;
    const kept: string[] = [];
    for (let after = TOMBSTONES_FROM_START; ;) {
        const page = listTombstones(run.sourceId, after, PASS_PAGE_SIZE);
        if (page.isErr()) return err({ type: "store_failed", cause: page.error });
        const moved: string[] = [];
        for (const tombstone of page.value) {
            if (await trashEntry(run.opts.sourcesDir, run.sourceId, tombstone.entry, run.opts.publish)) moved.push(tombstone.id);
            else kept.push(tombstone.entry);
        }
        if (moved.length > 0) {
            appendFileSync(run.tombstoneSpool, `${moved.join("\n")}\n`);
            count += moved.length;
        }
        const last = page.value.at(-1);
        if (page.value.length < PASS_PAGE_SIZE || last === undefined) return ok({ count, kept });
        after = { removedAt: last.removedAt, id: last.id };
    }
}

function deleteSpooledTombstones(spoolPath: string): Result<void, PassError> {
    for (const page of spooledPages(spoolPath, PASS_PAGE_SIZE)) {
        const deleted = deleteTombstones(page);
        if (deleted.isErr()) return err({ type: "store_failed", cause: deleted.error });
    }
    return ok(undefined);
}

function* streamOutcomes(spoolPath: string, remaining: Iterable<ItemRun>): Generator<ItemPassOutcome> {
    for (const line of readNdjsonLines(spoolPath)) {
        const parsed = JSON.parseWith(line, itemPassOutcomeSchema);
        if (parsed === null) throw new Error("malformed spooled item outcome");
        yield parsed;
    }
    for (const item of remaining) yield item.outcome;
}

/**
 * Run one pass of a source (project-sources, design decision 5). Only the queue of the source calls it, thus one pass
 * of a source runs at one time.
 */
export async function runPass(
    sourceId: string,
    cause: PassCause,
    opts: PassOpts,
    progress: PassProgress = { done: 0, total: null },
): Promise<Result<PassOutcome, PassError>> {
    const storeFailed = (e: DbError | HarnessDbError): Result<never, PassError> => err({ type: "store_failed", cause: e });
    const source = getSource(sourceId);
    if (source.isErr()) return storeFailed(source.error);
    if (source.value === null) return ok({ kind: "gone" });
    const prior = getSourceState(sourceId);
    if (prior.isErr()) return storeFailed(prior.error);
    progress.total = lastFileCount(prior.value?.reportJson ?? null);

    const prepared = await prepareRoot(opts.sourcesDir, join(opts.sourcesDir, sourceId));
    if (prepared.isErr()) return err(prepared.error);
    const report = new ReportBuilder();
    const run: PassRun = {
        sourceId,
        opts,
        report,
        ...prepared.value,
        outcomeSpool: join(prepared.value.stagingDir, "outcomes.ndjson"),
        tombstoneSpool: join(prepared.value.stagingDir, "tombstones.ndjson"),
        refusedSpool: join(prepared.value.stagingDir, "refused.ndjson"),
        currentItemEntry: null,
        marked: false,
        retagged: false,
        blocked: false,
        sawUnreachable: false,
        stagedBytes: 0,
    };

    try {
        const profile = await opts.profileStatus(sourceId);
        if (profile.isErr()) return storeFailed(profile.error);
        // An upgrade of the harness can clear a profile, and then its row is `pending` while no file of the source changed.
        const wanted = profile.value === null || profile.value === "pending" || (profile.value === "failed" && cause !== "chat_open");
        if (prior.value === null || wanted) {
            const marked = ensureMarked(run);
            if (marked.isErr()) return err(marked.error);
            if (!marked.value) return ok({ kind: "gone" });
        }

        const tombstones = await trashTombstones(run);
        if (tombstones.isErr()) return err(tombstones.error);
        const folders = await opts.protectedFolders();
        const stop: { error: PassError | null } = { error: null };
        const merged = await mergeWalk(
            run,
            new RecordCursor(opts.records, sourceId),
            (onItemDone) => walkItems(run, folders, stop, onItemDone),
            progress,
            tombstones.value.kept,
            () => stop.error,
        );
        if (merged.isErr()) return err(merged.error);
        if (merged.value === null) return ok({ kind: "gone" });

        await rm(run.trashDir, { recursive: true, force: true });
        if (tombstones.value.count > 0) {
            const marked = ensureMarked(run);
            if (marked.isErr()) return err(marked.error);
            if (!marked.value) return ok({ kind: "gone" });
            const deleted = deleteSpooledTombstones(run.tombstoneSpool);
            if (deleted.isErr()) return err(deleted.error);
        }

        const proof = report.proof();
        const changesBefore = prior.value?.recordChanges ?? 0;
        const passReport: PassReport = { cause, endedAt: new Date().toISOString(), counts: report.counts, paths: report.paths };
        // Keep a prior refusal block while any item is unreachable so unfinished refusal cleanup cannot re-expose staged files.
        const written = writeSourceState(sourceId, {
            stagedBytes: run.stagedBytes,
            reportJson: JSON.stringify(passReport),
            items: streamOutcomes(run.outcomeSpool, report.items.values()),
            blocked: (prior.value?.blocked ?? false) && run.sawUnreachable,
            ...proof,
            changesBefore,
        });
        if (written.isErr()) return storeFailed(written.error);
        if (written.value === 0) return ok({ kind: "gone" });
        if (run.stagedBytes > SIZE_ALERT_BYTES)
            getLogger("sources").warn({ sourceId, stagedBytes: run.stagedBytes }, "the staged bytes of a source pass 500 GB");
        return ok({
            kind: "passed",
            report: passReport,
            pending: run.marked || (prior.value?.state.profilePending ?? false),
            retagged: run.retagged,
            sight: { isLost: losesSight(proof.unprovenPlaces, prior.value?.unprovenPlaces ?? null), recordChanges: changesBefore },
        });
    } finally {
        await rm(run.outcomeSpool, { force: true });
        await rm(run.tombstoneSpool, { force: true });
        await rm(run.refusedSpool, { force: true });
    }
}

/** Set `blocked = 1` on refusal detection (without setting `profile_pending`) so a crash or failed cleanup hides the source from every view. */
function blockSourceForRefusal(run: PassRun): Result<boolean, PassError> {
    if (run.blocked) return ok(true);
    const blocked = markSourceBlocked(run.sourceId);
    if (blocked.isErr()) return err({ type: "store_failed", cause: blocked.error });
    if (blocked.value === 0) return ok(false);
    run.blocked = true;
    return ok(true);
}

type RefusedBatch = { entries: string[]; withRecords: Set<string>; records: { path: string; hadHash: boolean }[]; spooled: boolean };

/** Clear hashes of a full refused page and spool its paths so a single large refused folder never exceeds one page in RAM. */
function spoolRefusedPage(run: PassRun, refused: RefusedBatch): Result<true | null, PassError> {
    const blocked = blockSourceForRefusal(run);
    if (blocked.isErr()) return err(blocked.error);
    if (!blocked.value) return ok(null);
    const marked = ensureMarked(run);
    if (marked.isErr()) return err(marked.error);
    if (!marked.value) return ok(null);
    const toClear = refused.records.filter((r) => r.hadHash).map((r) => r.path);
    if (toClear.length > 0) {
        const cleared = run.opts.records.clear(run.sourceId, toClear);
        if (cleared.isErr()) return err({ type: "store_failed", cause: cleared.error });
    }
    appendFileSync(run.refusedSpool, `${refused.records.map((r) => r.path).join("\n")}\n`);
    refused.records = [];
    refused.spooled = true;
    return ok(true);
}

/**
 * Flush pending refused items in crash-safe order with O(1) statements per page: block the source and mark
 * profile pending, clear hashes, rename each present entry to `.trash/` under the publish lock (failing closed with
 * `io_failed` and keeping `blocked = 1` on any rename error), then delete their records in bounded pages.
 */
async function flushRefused(run: PassRun, refused: RefusedBatch): Promise<Result<true | null, PassError>> {
    if (refused.entries.length === 0) return ok(true);
    const { entries, withRecords, records, spooled } = refused;
    refused.entries = [];
    refused.withRecords = new Set();
    refused.records = [];
    refused.spooled = false;

    const toTrash: string[] = [];
    for (const entry of entries) {
        if (withRecords.has(entry)) {
            toTrash.push(entry);
            continue;
        }
        const present = await lstat(join(run.filesDir, entry)).then(
            () => true,
            (cause: unknown) => (errnoCode(cause) === "ENOENT" ? false : null),
        );
        if (present === null) return err({ type: "io_failed", op: "stat the files of a refused item", cause: entry });
        if (present) toTrash.push(entry);
    }
    if (toTrash.length === 0 && records.length === 0 && !spooled) return ok(true);

    const blocked = blockSourceForRefusal(run);
    if (blocked.isErr()) return err(blocked.error);
    if (!blocked.value) return ok(null);
    const marked = ensureMarked(run);
    if (marked.isErr()) return err(marked.error);
    if (!marked.value) return ok(null);

    const toClear = records.filter((r) => r.hadHash).map((r) => r.path);
    if (toClear.length > 0) {
        const cleared = run.opts.records.clear(run.sourceId, toClear);
        if (cleared.isErr()) return err({ type: "store_failed", cause: cleared.error });
    }
    for (const entry of toTrash) {
        if (!(await trashEntry(run.opts.sourcesDir, run.sourceId, entry, run.opts.publish))) {
            return err({ type: "io_failed", op: "trash the files of a refused item", cause: entry });
        }
    }
    const removeChunk = (paths: readonly string[]): Result<true, PassError> => {
        if (paths.length === 0) return ok(true);
        const removed = run.opts.records.remove(run.sourceId, paths);
        if (removed.isErr()) return err({ type: "store_failed", cause: removed.error });
        run.report.counts.removed += paths.length;
        return ok(true);
    };
    const remMem = removeChunk(records.map((r) => r.path));
    if (remMem.isErr()) return remMem;
    if (spooled) {
        for (const page of spooledPages(run.refusedSpool, STAGED_FILE_PAGE)) {
            const rem = removeChunk(page);
            if (rem.isErr()) return rem;
        }
        await rm(run.refusedSpool, { force: true });
    }
    return ok(true);
}

async function mergeWalk(
    run: PassRun,
    cursor: RecordCursor,
    makeWalk: (onItemDone: () => void) => AsyncIterable<WalkEvent>,
    progress: PassProgress,
    keptEntries: readonly string[],
    walkError: () => PassError | null,
): Promise<Result<true | null, PassError>> {
    const kept = new KeptPaths();
    for (const entry of keptEntries) kept.add(entry, entry);
    let batch: Batch = { stage: [], identify: [], remove: [] };
    let again: StageEntry[] = [];
    const refused: RefusedBatch = { entries: [], withRecords: new Set(), records: [], spooled: false };
    const storeFailed = (cause: DbError): Result<never, PassError> => err({ type: "store_failed", cause });

    const evictCompletedItems = (): void => {
        if (run.report.items.size < PASS_PAGE_SIZE) return;
        const pinned = new Set<string>();
        if (run.currentItemEntry !== null) pinned.add(run.currentItemEntry);
        for (const entry of [...batch.stage, ...batch.identify]) pinned.add(entry.item.item.entry);
        for (const entry of again) pinned.add(entry.item.item.entry);
        for (const owner of kept.owners()) pinned.add(owner);
        run.report.evictCompleted(pinned, run.outcomeSpool);
    };

    const pushAgain = (entries: readonly StageEntry[]): void => {
        for (const entry of entries) {
            // Keep pending retries bounded to one page; overflow reports as unstable instead of growing memory without limit.
            if (again.length < STAGED_FILE_PAGE) again.push(entry);
            else run.report.leaveOut("unstable", entry.rel, entry.item);
        }
    };

    const keepRecord = (record: StagedFileRecord): void => {
        run.report.counts.kept += 1;
        if (record.sha256 === null) return;
        run.stagedBytes += record.sizeBytes;
        run.report.staged(record.path, record.sizeBytes);
    };
    const flushIfFull = async (): Promise<Result<true | null, PassError>> => {
        if (batch.stage.length + batch.identify.length + batch.remove.length < STAGED_FILE_PAGE) return ok(true);
        const applied = await applyBatch(run, batch, false);
        batch = { stage: [], identify: [], remove: [] };
        if (applied.isErr()) return err(applied.error);
        if (applied.value === null) return ok(null);
        pushAgain(applied.value);
        evictCompletedItems();
        return ok(true);
    };
    const settleBefore = async (path: string | null): Promise<Result<true | null, PassError>> => {
        for (;;) {
            const record = cursor.peek();
            if (record.isErr()) return storeFailed(record.error);
            if (record.value === null || (path !== null && compareBytes(record.value.path, path) >= 0)) return ok(true);
            cursor.advance();
            if (kept.covers(record.value.path) || run.opts.arrived(record.value.path)) keepRecord(record.value);
            else batch.remove.push({ path: record.value.path, hadHash: record.value.sha256 !== null });
            const flushed = await flushIfFull();
            if (flushed.isErr() || flushed.value === null) return flushed;
        }
    };

    for await (const event of makeWalk(evictCompletedItems)) {
        if (event.kind === "refused") {
            // Persist the block on refusal detection before any cursor page read or `lstat` can fail.
            const blocked = blockSourceForRefusal(run);
            if (blocked.isErr()) return err(blocked.error);
            if (!blocked.value) return ok(null);
        }
        const settled = await settleBefore(event.rel);
        if (settled.isErr() || settled.value === null) return settled;
        if (event.kind === "refused") {
            if (refused.entries.length >= PASS_PAGE_SIZE) {
                const flushedRefused = await flushRefused(run, refused);
                if (flushedRefused.isErr() || flushedRefused.value === null) return flushedRefused;
            }
            refused.entries.push(event.entry);
            for (;;) {
                const rec = cursor.peek();
                if (rec.isErr()) return storeFailed(rec.error);
                if (rec.value === null || !isUnderEntry(rec.value.path, event.entry)) break;
                cursor.advance();
                refused.withRecords.add(event.entry);
                refused.records.push({ path: rec.value.path, hadHash: rec.value.sha256 !== null });
                if (refused.records.length >= STAGED_FILE_PAGE) {
                    const nextRec = cursor.peek();
                    if (nextRec.isErr()) return storeFailed(nextRec.error);
                    if (nextRec.value !== null && isUnderEntry(nextRec.value.path, event.entry)) {
                        const spooled = spoolRefusedPage(run, refused);
                        if (spooled.isErr() || spooled.value === null) return spooled;
                    } else {
                        const flushedRefused = await flushRefused(run, refused);
                        if (flushedRefused.isErr() || flushedRefused.value === null) return flushedRefused;
                    }
                }
            }
            continue;
        }
        if (refused.entries.length > 0) {
            const flushedRefused = await flushRefused(run, refused);
            if (flushedRefused.isErr() || flushedRefused.value === null) return flushedRefused;
        }
        if (event.kind === "keep") {
            kept.add(event.rel, event.owner);
            continue;
        }
        const next = cursor.peek();
        if (next.isErr()) return storeFailed(next.error);
        const record = next.value?.path === event.rel ? next.value : null;
        if (record !== null) cursor.advance();
        run.report.counts.files += 1;
        progress.done += 1;
        const isSame = record !== null && record.versionTag === event.tag && record.sha256 !== null && record.identityRead;
        const stagedFacts = isSame ? await stagedFile(run.filesDir, event.rel) : null;
        if (record !== null && record.sha256 !== null && stagedFacts !== null) {
            if (stagedFacts.dev !== event.dev || stagedFacts.ino !== event.ino) {
                run.report.counts.copied += 1;
                run.report.counts.copiedBytes += record.sizeBytes;
            }
            if (record.identity === event.identity) {
                event.item.owed -= 1;
                run.report.counts.unchanged += 1;
                run.stagedBytes += record.sizeBytes;
                run.report.staged(event.rel, record.sizeBytes);
                continue;
            }
            const { path, versionTag, sizeBytes, sha256 } = record;
            batch.identify.push({ file: { path, versionTag, sizeBytes, sha256, identity: event.identity }, item: event.item });
        } else batch.stage.push({ rel: event.rel, hasRecord: record !== null, oldHash: record?.sha256 ?? null, item: event.item });
        const flushed = await flushIfFull();
        if (flushed.isErr() || flushed.value === null) return flushed;
    }
    if (refused.entries.length > 0) {
        const flushedRefused = await flushRefused(run, refused);
        if (flushedRefused.isErr() || flushedRefused.value === null) return flushedRefused;
    }
    const failed = walkError();
    if (failed !== null) return err(failed);
    const settled = await settleBefore(null);
    if (settled.isErr() || settled.value === null) return settled;
    const applied = await applyBatch(run, batch, false);
    if (applied.isErr() || applied.value === null) return applied.map(() => null);
    pushAgain(applied.value);

    for (let attempt = 1; attempt <= RETRIES && again.length > 0; attempt += 1) {
        const retried = await applyBatch(run, { stage: again.map((entry) => ({ ...entry, oldHash: null })), identify: [], remove: [] }, attempt === RETRIES);
        if (retried.isErr() || retried.value === null) return retried.map(() => null);
        again = retried.value;
    }
    return ok(true);
}

/** The `lstat` of the staged file of `rel` when it is a regular file under `files/`, else `null`. A person can delete it under the root. */
async function stagedFile(filesDir: string, rel: string): Promise<BigIntStats | null> {
    const facts = await lstat(join(filesDir, rel), { bigint: true }).catch(() => null);
    return facts?.isFile() === true ? facts : null;
}

/** A complete file of a download: its path below the folder of its item, its size, and the hash of its transfer. */
export type ArrivedFile = { readonly below: string; readonly sizeBytes: number; readonly sha256: string };

/**
 * What the stage of an arrived file did. `version` is the version that the harness gives for the staged file. `left_out`: a rule of the walk leaves the file out of the project, and a new
 * download changes nothing. `failed`: a later stage can pass.
 */
export type ArrivedOutcome =
    { readonly kind: "staged"; readonly rel: string; readonly version: string } | { readonly kind: "left_out" | "failed"; readonly reason: string };

/** What {@link stageArrived} reads and writes beyond SQLite. */
export type ArrivedOpts = Pick<PassOpts, "sourcesDir" | "link" | "publish" | "protectedFolders"> & { readonly records: Pick<SourceRecords, "writeArrived"> };

/** The folder in the root of a source for the temp files of the arrived files. A pass empties `.staging/` at its start, thus they stay out of it. */
export function arrivedDirOf(sourcesDir: string, sourceId: string): string {
    return join(sourcesDir, sourceId, ".arrived");
}

/** Why the walk leaves the file at `rel`, `below` the folder of its item, out of the project, or `null`. */
function leftOutReason(rel: string, below: string): string | null {
    const segments = below.split("/");
    if (isHiddenBelow(below, true)) return "a hidden file or folder is not a file of the project";
    const noise = segments.slice(0, -1).find((segment) => isIgnoredWalkDir(segment, process.platform));
    if (noise !== undefined) return `a folder with the name "${noise}" is not read as data of the project`;
    if (breaksPathRule(rel)) return "the path is too long, or a character of it is not permitted";
    if (quarantineReason(below) !== undefined) return "a file with this name is a partial or a temporary file";
    return null;
}

/** The text of a stage result that staged nothing. */
function arrivedFailure(result: Exclude<StageResult, { kind: "staged" }>): Extract<ArrivedOutcome, { reason: string }> {
    switch (result.kind) {
        case "uncopied":
            return { kind: "failed", reason: "the file needs a copy, because the disk cannot link it, and the user did not permit a copy for this project" };
        case "link":
            return { kind: "left_out", reason: "the path goes through a link" };
        case "gone":
            return { kind: "failed", reason: "the file is not there any more" };
        case "item_removed":
            return { kind: "failed", reason: "the user removed the folder from the project" };
        case "blocked":
            return { kind: "failed", reason: "another file of the project holds the place of the file, or the file is in use" };
        case "in_place":
        case "replace":
        case "unstable":
            return { kind: "failed", reason: "the file changed during its stage" };
        case "unreadable":
        case "copy_failed":
            return { kind: "failed", reason: "the file could not be staged" };
        default: {
            const exhaustive: never = result;
            throw new Error(`unhandled stage result: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * Stage the complete files of a download with no pass: link or copy each one as a pass does, and write its record with
 * the hash of the transfer and the version tag that the file has after its link. Thus the next pass finds equal tags and
 * reads no byte. It runs beside a pass of the source: the two share the publish lock, and the caller names the paths to
 * the pass (`PassOpts.arrived`) before this call. The result has one outcome for each file, in the order of `files`.
 */
export async function stageArrived(
    sourceId: string,
    item: WalkItem,
    files: readonly ArrivedFile[],
    opts: ArrivedOpts,
): Promise<Result<ArrivedOutcome[], PassError>> {
    // The mark comes before the first change of a record, as in a pass. It also makes the state row that the view of the project reads.
    const marked = markProfilePending(sourceId);
    if (marked.isErr()) return err({ type: "store_failed", cause: marked.error });
    const gone = (): ArrivedOutcome[] => files.map(() => arrivedFailure({ kind: "item_removed" }));
    if (marked.value === 0) return ok(gone());
    const stagingDir = join(arrivedDirOf(opts.sourcesDir, sourceId), randomUUIDv7());
    const place = await prepareRoot(opts.sourcesDir, join(opts.sourcesDir, sourceId), stagingDir);
    if (place.isErr()) return err(place.error);
    try {
        const reach = await reachOf(item, await opts.protectedFolders());
        if (reach.kind !== "folder") return ok(files.map(() => arrivedFailure({ kind: "unreadable" })));
        const run: StageRun = { sourceId, opts, filesDir: place.value.filesDir, stagingDir };
        const itemRun: ItemRun = {
            item,
            outcome: emptyOutcome(item.id),
            owed: 0,
            openRoot: reach.root,
            openRel: (rel) => rel.slice(item.entry.length + 1),
        };
        const outcomes: ArrivedOutcome[] = [];
        for (let start = 0; start < files.length; start += STAGED_FILE_PAGE) {
            const page = files.slice(start, start + STAGED_FILE_PAGE);
            const staged = await stageArrivedPage(run, itemRun, page, opts.records);
            if (staged.isErr()) return err(staged.error);
            outcomes.push(...staged.value);
        }
        return ok(outcomes);
    } finally {
        await rm(stagingDir, { recursive: true, force: true });
    }
}

async function stageArrivedPage(
    run: StageRun,
    item: ItemRun,
    files: readonly ArrivedFile[],
    records: Pick<SourceRecords, "writeArrived">,
): Promise<Result<ArrivedOutcome[], PassError>> {
    const width = new PQueue({ concurrency: COPY_WIDTH });
    const relOf = (file: ArrivedFile): string => `${item.item.entry}/${file.below}`;
    const outcomes = new Map<string, ArrivedOutcome>();
    const placed = new Map<string, BigIntStats>();
    const given = new Map(files.map((file) => [relOf(file), file]));
    const settle = async (rel: string, result: StageResult): Promise<void> => {
        if (result.kind !== "staged") {
            outcomes.set(rel, arrivedFailure(result));
            return;
        }
        const facts = await stagedFile(run.filesDir, rel);
        const before = placed.get(rel);
        if (facts === null) outcomes.set(rel, arrivedFailure({ kind: "gone" }));
        // A pass or a person can replace the file after its rename, and the version must name the bytes of the download.
        else if (before === undefined || !sameContent(before, facts)) outcomes.set(rel, arrivedFailure({ kind: "unstable" }));
        else outcomes.set(rel, { kind: "staged", rel, version: diskVersionOf(facts) });
    };

    const prepared: PreparedFile[] = [];
    await Promise.all(
        [...given].map(([rel, file]) =>
            width.add(async () => {
                const reason = leftOutReason(rel, file.below) ?? ((await holdsOtherCase(run.filesDir, rel)) ? CASE_CLASH_REASON : null);
                if (reason !== null) {
                    outcomes.set(rel, { kind: "left_out", reason });
                    return;
                }
                const entry: StageEntry = { rel, hasRecord: false, oldHash: null, item };
                const outcome = await openItemFile(entry, ({ handle, realPath }) => prepareNew(handle, realPath, run, entry));
                if (outcome.kind === "prepared") prepared.push(outcome.prepared);
                else await settle(rel, outcome);
            }),
        ),
    );
    for (const { entry, before } of prepared) placed.set(entry.rel, before);
    const published = await publishBatch(run, prepared);
    if (published.isErr()) return err(published.error);
    const links = await Promise.all(
        published.value.publishedLinks.map((link) =>
            width.add(async () => ({ entry: link.entry, result: await tagPublishedLink(link, given.get(link.entry.rel)) })),
        ),
    );
    const staged: StagedFile[] = [];
    await Promise.all(
        [...published.value.results, ...links].map(({ entry, result }) =>
            width.add(async () => {
                const same = result.kind === "staged" && result.file.sha256 === given.get(entry.rel)?.sha256;
                await settle(entry.rel, result.kind === "staged" && !same ? { kind: "unstable" } : result);
                if (result.kind === "staged" && outcomes.get(entry.rel)?.kind === "staged") staged.push(result.file);
            }),
        ),
    );
    if (staged.length > 0) {
        const written = records.writeArrived(run.sourceId, staged);
        if (written.isErr()) return err({ type: "store_failed", cause: written.error });
    }
    return ok(files.map((file) => outcomes.get(relOf(file)) ?? arrivedFailure({ kind: "gone" })));
}

const CASE_CLASH_REASON = "the project has a file or a folder whose name differs only in the case of its letters";

/**
 * True when a file system with no regard to case holds the place of `rel` under a name of another case (decision 3). Only a
 * present place reads the names of its folder.
 */
async function holdsOtherCase(filesDir: string, rel: string): Promise<boolean> {
    if ((await lstat(join(filesDir, rel)).catch(() => null)) === null) return false;
    const names = await readdir(dirname(join(filesDir, rel))).catch((): string[] => []);
    return !names.includes(basename(rel));
}

/** The record of a published link of a download: the tag of the file after its link and rename, and the hash of the transfer. No byte is read. */
function tagPublishedLink(p: Extract<PreparedFile, { kind: "link" }>, file: ArrivedFile | undefined): Promise<StageResult> {
    return openItemFile(p.entry, async ({ handle }): Promise<StageResult> => {
        const facts = await handle.stat({ bigint: true });
        if (file === undefined || facts.dev !== p.before.dev || facts.ino !== p.before.ino || Number(facts.size) !== file.sizeBytes) {
            return { kind: "unstable" };
        }
        return { kind: "staged", copied: false, file: recordOf(p.entry.rel, facts, file.sha256) };
    });
}
