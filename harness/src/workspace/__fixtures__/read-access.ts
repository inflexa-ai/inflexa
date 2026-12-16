/** Test values of the read access: a target of the own tree, and an access that refuses each path. */

import { okAsync } from "neverthrow";

import { EMPTY_PROJECT_VIEW } from "../project-view.js";
import { createReadAccess, type ReadAccess, type ReadTarget } from "../read-access.js";

/** The read access of a session whose own tree is `root`, and whose view holds nothing more. */
export function readAccessOver(root: string): ReadAccess {
    return createReadAccess({ resolveWorkspaceRoot: () => Promise.resolve(root), resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) });
}

/** The target of a path of the own tree of `analysisId`, as a fake read seam gives it. */
export function ownTarget(path: string, analysisId = "analysis-001"): ReadTarget {
    const prefix = `/${analysisId}/`;
    const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path.startsWith("/") ? path.slice(1) : path;
    return {
        kind: "ok",
        root: { kind: "own" },
        hostRoot: `/fake/${analysisId}`,
        relative,
        absolute: `/fake/${analysisId}/${relative}`,
        canonical: `/${analysisId}/${relative}`,
    };
}

/** A read access for a fake read seam whose test reads no path through it: each path is out of scope, and the view is empty. */
export const refusingReadAccess: ReadAccess = {
    resolve: () => okAsync({ kind: "out_of_scope" }),
    allows: (_session, paths) => okAsync(paths.map(() => ({ kind: "out_of_scope" }) as const)),
    open: () => okAsync({ kind: "out_of_scope" }),
    openEach: (_session, paths) => okAsync(paths.map(() => ({ kind: "out_of_scope" }) as const)),
    list: () => okAsync({ kind: "out_of_scope" }),
    stat: () => okAsync({ kind: "out_of_scope" }),
    view: () => okAsync(EMPTY_PROJECT_VIEW),
};
