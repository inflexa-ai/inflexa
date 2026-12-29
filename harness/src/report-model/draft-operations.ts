/**
 * The pure operations that compose a draft report document.
 *
 * An operation takes the draft, an operation value, and the pinned snapshot. It gives a new draft, or a
 * typed refusal in the error channel. It mutates nothing. Thus a refused operation leaves the input draft
 * as it was.
 *
 * An operation validates the delta only. It parses the new payload with the draft grammar. It scans the
 * ids that the payload brings, and it resolves each new reference against the snapshot with the
 * structural tier. The completeness rules gate one time, at the finish.
 *
 * The candidate shares each untouched branch with the input draft. An operation rebuilds only the path to
 * the edit. Thus the input stays intact, and the memory cost stays small.
 *
 * A destination names an anchor, not an index. An index breaks when the tree changes under the agent, and
 * an anchor id stays stable.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { AtomBlock } from "../contracts/report-blocks.js";
import type { UnresolvedReference } from "../contracts/report-reference.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { walkBlocks } from "./block-walk.js";
import { DraftBlockSchema, type DraftBlock, type DraftDocument, type DraftSectionBlock } from "./draft.js";
import type { ReportSnapshot } from "./reference-resolver.js";
import { stampReferenceHashes } from "./reference-stamp.js";
import { validateReferenceStructure } from "./structural-validation.js";

/**
 * The closed set of refusal reasons. Each operation gives a subset of these.
 *
 * `unknown-target` means that no block holds an id that the operation named. `conflicting-destination`
 * means that the destination named two places at one time. The two are separate because the repair
 * differs: the first sends the agent to the outline for a correct id, and the second tells it to drop one
 * of the fields it gave.
 */
export type DraftRefusalReason =
    | "malformed-block"
    | "duplicate-id"
    | "unknown-target"
    | "conflicting-destination"
    | "unresolved-reference"
    | "cycle"
    | "atom-at-root"
    | "not-a-section"
    | "payload-kind-mismatch";

/**
 * A typed refusal. It carries the reason and a prose detail. The `unresolved-reference` reason also
 * carries each reference that the snapshot does not resolve.
 */
export type DraftRefusal =
    | { reason: Exclude<DraftRefusalReason, "unresolved-reference">; detail: string }
    | { reason: "unresolved-reference"; detail: string; unresolved: UnresolvedReference[] };

/** The place inside a parent. The default place is `end`. An anchor names a sibling id. */
export type DraftPlace = "start" | "end" | { before: string } | { after: string };

/** The destination of an add or a move. `parentId` names a section, or the root when it is absent. */
export type DraftDestination = {
    parentId?: string;
    place?: DraftPlace;
};

/** The add operation value. The payload can be an atom, or a section that carries children. */
export type AddOperation = {
    block: unknown;
    destination?: DraftDestination;
};

/**
 * The change operation value. A `title` retitles a section target. A `block` replaces an atom target.
 * The operation stamps the target id on the block, thus an id mismatch is unrepresentable.
 */
export type ChangeOperation = {
    targetId: string;
} & ({ title: string } | { block: unknown });

/** The remove operation value. It names one block by its id. */
export type RemoveOperation = {
    targetId: string;
};

/** The move operation value. It names one block, and a destination with the shape of the add destination. */
export type MoveOperation = {
    targetId: string;
    destination?: DraftDestination;
};

/**
 * Set the title of the document.
 *
 * A title carries no id and no reference, thus it needs none of the shared checks and it cannot refuse.
 * The document schema requires a non-empty title, and the finish reports an empty one as a gap.
 */
export function setTitle(draft: DraftDocument, title: string): DraftDocument {
    return { ...draft, title };
}

/** A new block, where each oncoprint says which genes it draws. A stored block with none draws all of them, thus an older report keeps its picture. */
function withGenes(block: AtomBlock): AtomBlock;
function withGenes(block: DraftBlock): DraftBlock;
function withGenes(block: DraftBlock): DraftBlock {
    if (block.kind === "section") return { ...block, blocks: block.blocks.map((child) => withGenes(child)) };
    return block.kind === "chart" && block.chartType === "oncoprint" ? { ...block, genes: block.genes ?? "most altered" } : block;
}

/**
 * Add a block at a destination.
 *
 * The root admits a section only, thus an atom at the root refuses. The validation covers the payload and
 * each of its descendants.
 *
 * The stamp runs before the parse. Thus a reference that names a path of the snapshot and no hash carries
 * the hash of that path when the grammar reads it.
 */
export function addBlock(draft: DraftDocument, operation: AddOperation, snapshot: ReportSnapshot): Result<DraftDocument, DraftRefusal> {
    const stamped = stampReferenceHashes(operation.block, snapshot);
    if (stamped.isErr()) {
        return err(stamped.error);
    }
    const parsed = DraftBlockSchema.safeParse(stamped.value);
    if (!parsed.success) {
        return err(malformed(parsed.error));
    }
    const block = withGenes(parsed.data);
    return resolveDestination(draft, operation.destination).andThen((destination): Result<DraftDocument, DraftRefusal> => {
        if (destination.parentIsRoot && block.kind !== "section") {
            return err({ reason: "atom-at-root", detail: `a ${block.kind} block cannot sit at the root` });
        }
        return insertAt(draft, destination.containerPath, destination.index, block).andThen((candidate) => commit(candidate, block, snapshot));
    });
}

/**
 * Change one block by its id.
 *
 * A section target takes a title, and its children stay as they are. An atom target takes a full block,
 * and a kind change is permitted. A payload that does not match the target kind refuses.
 */
export function changeBlock(draft: DraftDocument, operation: ChangeOperation, snapshot: ReportSnapshot): Result<DraftDocument, DraftRefusal> {
    const target = locate(draft, operation.targetId);
    if (target === undefined) {
        return err({ reason: "unknown-target", detail: `no block holds the id ${operation.targetId}` });
    }
    const { containerPath, index } = target;

    if (target.block.kind === "section") {
        if (!("title" in operation)) {
            return err({ reason: "payload-kind-mismatch", detail: `the section ${operation.targetId} takes a title, not a block payload` });
        }
        const retitled: DraftSectionBlock = { ...target.block, title: operation.title };
        return replaceAt(draft, containerPath, index, retitled).andThen((candidate) => commit(candidate, undefined, snapshot));
    }

    if ("title" in operation) {
        return err({ reason: "payload-kind-mismatch", detail: `the block ${operation.targetId} is an atom, and it takes a full block, not a title` });
    }
    const payload = parseUnknownRecord(operation.block);
    if (payload === undefined) {
        return err({ reason: "malformed-block", detail: "the payload is not an object" });
    }
    // The id stamp sets the target id on the payload before the parse. Thus an id mismatch is
    // unrepresentable, and a replacement always keeps the id of its target.
    const withId = { ...payload, id: operation.targetId };
    // The hash stamp then fills each absent reference hash from the snapshot, thus the grammar reads a
    // complete pin. The two stamps are independent, because one reads the block and one reads a reference.
    const hashed = stampReferenceHashes(withId, snapshot);
    if (hashed.isErr()) {
        return err(hashed.error);
    }
    const parsed = DraftBlockSchema.safeParse(hashed.value);
    if (!parsed.success) {
        return err(malformed(parsed.error));
    }
    if (parsed.data.kind === "section") {
        return err({ reason: "payload-kind-mismatch", detail: `the block ${operation.targetId} is an atom, and it cannot take a section payload` });
    }
    const { block } = target;
    const isOlder = block.kind === "chart" && block.chartType === "oncoprint" && block.genes === undefined;
    const replacement = isOlder ? parsed.data : withGenes(parsed.data);
    return replaceAt(draft, containerPath, index, replacement).andThen((candidate) => commit(candidate, replacement, snapshot));
}

/**
 * Remove one block by its id.
 *
 * A removed section takes its whole subtree. A removed id is free for a later add.
 */
export function removeBlock(draft: DraftDocument, operation: RemoveOperation, snapshot: ReportSnapshot): Result<DraftDocument, DraftRefusal> {
    const target = locate(draft, operation.targetId);
    if (target === undefined) {
        return err({ reason: "unknown-target", detail: `no block holds the id ${operation.targetId}` });
    }
    const { containerPath, index } = target;
    return removeAt(draft, containerPath, index).andThen((candidate) => commit(candidate, undefined, snapshot));
}

/**
 * Move one block to a destination.
 *
 * The moved block keeps its subtree. A section must not move into its own subtree, thus a move into the
 * subtree refuses with a cycle. A move with the moved block as its own anchor refuses.
 */
export function moveBlock(draft: DraftDocument, operation: MoveOperation, snapshot: ReportSnapshot): Result<DraftDocument, DraftRefusal> {
    const target = locate(draft, operation.targetId);
    if (target === undefined) {
        return err({ reason: "unknown-target", detail: `no block holds the id ${operation.targetId}` });
    }
    const movedBlock = target.block;
    const movedPath = target.path;

    const place = operation.destination?.place;
    if (place !== undefined && place !== "start" && place !== "end") {
        const anchorId = "before" in place ? place.before : place.after;
        if (anchorId === operation.targetId) {
            return err({ reason: "unknown-target", detail: `the block ${operation.targetId} cannot anchor its own move` });
        }
    }

    return resolveDestination(draft, operation.destination).andThen((destination): Result<DraftDocument, DraftRefusal> => {
        if (destination.parentIsRoot && movedBlock.kind !== "section") {
            return err({ reason: "atom-at-root", detail: `a ${movedBlock.kind} block cannot sit at the root` });
        }
        // The moved block spans each path that starts with its own path. A destination inside that span is
        // a move into the block's own subtree, thus it is a cycle.
        if (movedBlock.kind === "section" && isPrefix(movedPath, destination.containerPath)) {
            return err({ reason: "cycle", detail: `the section ${operation.targetId} cannot move into its own subtree` });
        }
        // The removal shifts the sibling indices of the old parent. Thus the destination resolves again
        // against the reduced tree, and the fresh path and index address the correct place.
        return removeAt(draft, target.containerPath, target.index).andThen((afterRemove) =>
            resolveDestination(afterRemove, operation.destination)
                .andThen((landing) => insertAt(afterRemove, landing.containerPath, landing.index, movedBlock))
                .andThen((candidate) => commit(candidate, undefined, snapshot)),
        );
    });
}

/** One block, the path of child indices from the root to the block, and the section that holds it. */
export type Located = {
    block: DraftBlock;
    path: number[];
    /** The path of the container that holds the block, empty when the container is the root. */
    containerPath: number[];
    /** The index of the block inside its container. */
    index: number;
    /** The section that holds the block, or `undefined` when the block sits at the root. */
    parent?: DraftSectionBlock;
};

/** A resolved destination: the container path, the insert index, and whether the container is the root. */
type ResolvedDestination = {
    containerPath: number[];
    index: number;
    parentIsRoot: boolean;
};

/**
 * Resolve a destination to a container path and an insert index.
 *
 * An anchor place implies its parent. A named parent that does not hold the anchor refuses. A named
 * parent that is not a section refuses.
 */
function resolveDestination(document: DraftDocument, destination: DraftDestination | undefined): Result<ResolvedDestination, DraftRefusal> {
    const place: DraftPlace = destination?.place ?? "end";
    const parentId = destination?.parentId;

    if (place !== "start" && place !== "end") {
        const anchorId = "before" in place ? place.before : place.after;
        const anchor = locate(document, anchorId);
        if (anchor === undefined) {
            return err({ reason: "unknown-target", detail: `no block holds the anchor id ${anchorId}` });
        }
        const containerPath = anchor.containerPath;
        const anchorIndex = anchor.index;
        const parentIsRoot = containerPath.length === 0;
        if (parentId !== undefined && idAtPath(document, containerPath) !== parentId) {
            return err({ reason: "unknown-target", detail: `the parent ${parentId} does not hold the anchor ${anchorId}` });
        }
        const index = "before" in place ? anchorIndex : anchorIndex + 1;
        return ok({ containerPath, index, parentIsRoot });
    }

    if (parentId === undefined) {
        const index = place === "start" ? 0 : document.sections.length;
        return ok({ containerPath: [], index, parentIsRoot: true });
    }

    const parent = locate(document, parentId);
    if (parent === undefined) {
        return err({ reason: "unknown-target", detail: `no block holds the parent id ${parentId}` });
    }
    if (parent.block.kind !== "section") {
        return err({ reason: "not-a-section", detail: `the block ${parentId} is a ${parent.block.kind}, not a section` });
    }
    const index = place === "start" ? 0 : parent.block.blocks.length;
    return ok({ containerPath: parent.path, index, parentIsRoot: false });
}

/**
 * Run the shared checks over a candidate, and give the candidate or a refusal.
 *
 * `added` is the block that the operation puts into the candidate, or `undefined` when the operation
 * brings no block. Both checks read the delta, because each block that was already in the draft passed
 * them on its own landing.
 *
 * The id scan counts the ids of `added` inside the candidate, and it refuses when one of them occurs more
 * than one time. A whole-draft scan would be wrong here: one duplicate that the draft already carries
 * would then refuse every later operation, including an operation on an untouched branch, and the agent
 * would read a refusal that names an id it never touched.
 */
function commit(candidate: DraftDocument, added: DraftBlock | undefined, snapshot: ReportSnapshot): Result<DraftDocument, DraftRefusal> {
    if (added === undefined) {
        return ok(candidate);
    }

    const addedIds: string[] = [];
    collectIds([added], addedIds);
    const counts = idCounts(candidate);
    for (const id of addedIds) {
        if ((counts.get(id) ?? 0) > 1) {
            return err({ reason: "duplicate-id", detail: `the id ${id} occurs more than one time in the draft` });
        }
    }

    const unresolved: UnresolvedReference[] = [];
    for (const entry of walkBlocks([added]).references) {
        validateReferenceStructure(entry.reference, snapshot, entry.encodingColumns).match(
            () => {},
            (failure) => {
                unresolved.push(failure);
            },
        );
    }
    unresolved.push(...unpinnedPmids(added, snapshot));
    if (unresolved.length > 0) {
        return err({ reason: "unresolved-reference", detail: `${unresolved.length} references do not resolve against the snapshot`, unresolved });
    }
    return ok(candidate);
}

/** A PubMed id written into a block: `PMID 123`, `PMID: 123`, or a PubMed URL. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a PubMed id in free prose has no grammar that a parser knows.
const WRITTEN_PMID = /\bPMID:?\s*(\d{1,9})\b|pubmed\.ncbi\.nlm\.nih\.gov\/(\d{1,9})/gi;

/**
 * Each PubMed id that a block writes and the pinned evidence does not hold. The report session searches no
 * literature, thus a paper enters a report only through a pinned citation, and an id in the prose names a
 * paper that no step of the analysis read.
 */
export function unpinnedPmids(added: unknown, snapshot: Pick<ReportSnapshot, "citations">): UnresolvedReference[] {
    const unresolved: UnresolvedReference[] = [];
    const seen = new Set<string>();
    for (const match of JSON.stringify(added).matchAll(WRITTEN_PMID)) {
        const id = match[1] ?? match[2];
        if (id === undefined || seen.has(id)) continue;
        seen.add(id);
        if (snapshot.citations?.includes(`pmid:${id}`) === true) continue;
        unresolved.push({
            reference: { kind: "citation", idKind: "pmid", id, raw: match[0] },
            reason: "artifact-missing",
            detail: `the block names pmid:${id}, which is not in the pinned evidence. Name a paper only through a citation block of the pinned evidence.`,
        });
    }
    return unresolved;
}

/**
 * Find a block by its id, with the path from the root. The search visits each block one time.
 *
 * The read surface needs the same search, thus this is the one find-by-id in the draft model.
 */
export function locate(document: DraftDocument, id: string): Located | undefined {
    return locateInBlocks(document.sections, id, [], undefined);
}

function locateInBlocks(blocks: DraftBlock[], id: string, prefix: number[], parent: DraftSectionBlock | undefined): Located | undefined {
    for (const [index, block] of blocks.entries()) {
        const path = [...prefix, index];
        if (block.id === id) {
            const located: Located = { block, path, containerPath: prefix, index };
            return parent === undefined ? located : { ...located, parent };
        }
        if (block.kind === "section") {
            const found = locateInBlocks(block.blocks, id, path, block);
            if (found !== undefined) {
                return found;
            }
        }
    }
    return undefined;
}

/** Give the id of the block at a path, or `undefined` for the root. */
function idAtPath(document: DraftDocument, path: number[]): string | undefined {
    if (path.length === 0) {
        return undefined;
    }
    let blocks: DraftBlock[] = document.sections;
    let block: DraftBlock | undefined;
    for (const index of path) {
        block = blocks[index];
        if (block !== undefined && block.kind === "section") {
            blocks = block.blocks;
        }
    }
    return block?.id;
}

/** Give the children array at a container path. The root path gives the sections of the document. */
function getChildren(document: DraftDocument, containerPath: number[]): DraftBlock[] {
    let blocks: DraftBlock[] = document.sections;
    for (const index of containerPath) {
        const node = blocks[index];
        if (node === undefined || node.kind !== "section") {
            // A container path names a section at each step, thus this branch never runs.
            return [];
        }
        blocks = node.blocks;
    }
    return blocks;
}

/** Give `true` when every member of the list is a section. The root of a draft holds sections alone. */
function isSectionBlocks(blocks: readonly DraftBlock[]): blocks is DraftSectionBlock[] {
    return blocks.every((block) => block.kind === "section");
}

/**
 * Rebuild the document with new children at a container path, and share each untouched branch.
 *
 * The root holds sections only, thus a root path with a child that is not a section refuses with
 * `atom-at-root` and gives no candidate. Each operation refuses an atom at the root before it builds a
 * candidate, thus no operation reaches this refusal.
 */
export function setChildren(document: DraftDocument, containerPath: number[], children: DraftBlock[]): Result<DraftDocument, DraftRefusal> {
    if (containerPath.length === 0) {
        if (!isSectionBlocks(children)) {
            const atom = children.find((child) => child.kind !== "section");
            return err({ reason: "atom-at-root", detail: `a ${atom?.kind ?? "non-section"} block cannot sit at the root` });
        }
        return ok({ ...document, sections: children });
    }
    return ok({ ...document, sections: setChildrenInBlocks(document.sections, containerPath, children) });
}

function setChildrenInBlocks<B extends DraftBlock>(blocks: B[], containerPath: number[], children: DraftBlock[]): B[] {
    const head = containerPath[0];
    if (head === undefined) {
        // setChildren splits off the root before it calls here, thus the path carries an index.
        return blocks;
    }
    const rest = containerPath.slice(1);
    const target = blocks[head];
    if (target === undefined || target.kind !== "section") {
        // A container path names a section at each step, thus this branch never runs.
        return blocks;
    }
    const updated = rest.length === 0 ? { ...target, blocks: children } : { ...target, blocks: setChildrenInBlocks(target.blocks, rest, children) };
    const copy = blocks.slice();
    copy[head] = updated;
    return copy;
}

/** Insert a block at an index inside a container. */
function insertAt(document: DraftDocument, containerPath: number[], index: number, block: DraftBlock): Result<DraftDocument, DraftRefusal> {
    const children = getChildren(document, containerPath);
    return setChildren(document, containerPath, [...children.slice(0, index), block, ...children.slice(index)]);
}

/** Remove the block at an index inside a container. */
function removeAt(document: DraftDocument, containerPath: number[], index: number): Result<DraftDocument, DraftRefusal> {
    const children = getChildren(document, containerPath);
    return setChildren(document, containerPath, [...children.slice(0, index), ...children.slice(index + 1)]);
}

/** Replace the block at an index inside a container. */
function replaceAt(document: DraftDocument, containerPath: number[], index: number, block: DraftBlock): Result<DraftDocument, DraftRefusal> {
    const children = getChildren(document, containerPath);
    const next = children.slice();
    next[index] = block;
    return setChildren(document, containerPath, next);
}

/** Count how many blocks of the document hold each id. */
function idCounts(document: DraftDocument): Map<string, number> {
    const ids: string[] = [];
    collectIds(document.sections, ids);
    const counts = new Map<string, number>();
    for (const id of ids) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
}

function collectIds(blocks: readonly DraftBlock[], into: string[]): void {
    for (const block of blocks) {
        into.push(block.id);
        if (block.kind === "section") {
            collectIds(block.blocks, into);
        }
    }
}

/** Give `true` when `prefix` is a prefix of `path`, or equal to it. */
function isPrefix(prefix: number[], path: number[]): boolean {
    if (prefix.length > path.length) {
        return false;
    }
    for (let index = 0; index < prefix.length; index++) {
        if (prefix[index] !== path[index]) {
            return false;
        }
    }
    return true;
}

/** Reduce a parse failure to a `malformed-block` refusal that names the first fault. */
function malformed(error: z.ZodError): DraftRefusal {
    const issue = error.issues[0];
    if (issue === undefined) {
        // A ZodError carries at least one issue, thus this branch never runs.
        return { reason: "malformed-block", detail: "the block does not match the draft grammar" };
    }
    const location = issue.path.map((segment) => String(segment)).join(".");
    const detail = location.length > 0 ? `${location}: ${issue.message}` : issue.message;
    return { reason: "malformed-block", detail };
}
