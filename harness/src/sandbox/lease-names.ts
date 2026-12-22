/** The names and the paths of a lease. */

import { createHash, randomUUID } from "node:crypto";

import type { LeaseOwner, LeaseOwnerId } from "../state/sandbox-leases.js";
import { HARNESS_PRIVATE_DIR, tailWritePrefix, type ResolveWorkspaceRoot } from "../workspace/paths.js";

/**
 * The name of the lease object. The workflow id of each method starts with it and with the id of the lease, thus a purge
 * finds the methods of the leases of an analysis by the prefix `sandboxlease:{analysisId}:`.
 */
export const LEASE_OBJECT = "sandboxlease";

/**
 * The start of the id of each lease of an owner, or of one key of it. No id of an analysis holds a `/`, thus the prefix of
 * an analysis never matches a lease of an index root.
 */
export function leaseIdPrefix(owner: LeaseOwnerId, leaseKey?: string): string {
    const ownerPrefix = `${owner.analysisId ?? `index-root/${owner.indexRootId}`}:`;
    return leaseKey === undefined ? ownerPrefix : `${ownerPrefix}${leaseKey}:`;
}

/** The id of a new lease. Each request has its own id, thus late work of an ended lease never reaches the next one. */
export function newLeaseId(owner: LeaseOwner, leaseKey: string): string {
    return `${leaseIdPrefix(owner, leaseKey)}${randomUUID()}`;
}

const RANDOM_PART_LENGTH = randomUUID().length;

/**
 * A text with no lease id of the prefix. An agent reads the detail of a failure and can run commands, and the exec ids are
 * secret only while no command has the lease id. Thus a lease id goes into no prompt and no answer of a tool.
 */
export function withoutLeaseIds(text: string, prefix: string): string {
    const [head = "", ...rest] = text.split(prefix);
    return [head, ...rest.map((part) => part.slice(RANDOM_PART_LENGTH))].join("the lease");
}

/** The workspace-relative records directory of a lease. A machine sees this path, thus it holds only a hash of the id. */
export function leaseRecordTail(leaseId: string): string {
    return `${HARNESS_PRIVATE_DIR}/exec-records/${createHash("sha256").update(leaseId, "utf8").digest("hex").slice(0, 16)}`;
}

/** The last segment of the host root of each index root lease: the profile tree of its index root. */
const INDEX_ROOT_LEASE_ROOT_TAIL = "/profile";

/**
 * The host directory of the exec records of a lease. A lease of an analysis resolves the root of its analysis. A lease
 * of an index root has no session to resolve its root, thus it takes the root that its row records, and that root must
 * be the profile tree of an index root, the same as the check of the row.
 */
export async function leaseRecordsDirOf(lease: LeaseOwner & { readonly leaseId: string }, resolveWorkspaceRoot: ResolveWorkspaceRoot): Promise<string> {
    const tail = leaseRecordTail(lease.leaseId);
    if (lease.analysisId !== undefined) return tailWritePrefix({ workspaceRoot: await resolveWorkspaceRoot(lease.analysisId), tail });
    if (!lease.rootPath.endsWith(INDEX_ROOT_LEASE_ROOT_TAIL)) {
        throw new Error(`the root of a lease of the index root ${lease.indexRootId} is not the profile tree of an index root`);
    }
    return tailWritePrefix({ workspaceRoot: lease.rootPath, tail });
}
