/**
 * The parts of an ask that shows the exact change of a call. A host tool that changes stored content builds its ask
 * from them, thus the ask and the grant behave the same in each host.
 */

import { createHash } from "node:crypto";

import type { AskRequest } from "../approval/contract.js";

function sha256(text: string | Uint8Array): string {
    return createHash("sha256").update(text).digest("hex");
}

/**
 * A unified diff of one file: the lines between the common head and the common tail as one hunk. The cost grows with
 * the length of the file only.
 */
export function unifiedDiff(path: string, before: string | undefined, after: string | undefined): string {
    const a = before === undefined ? [] : before.split("\n");
    const b = after === undefined ? [] : after.split("\n");
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
    const removed = a.slice(head, a.length - tail);
    const added = b.slice(head, b.length - tail);
    if (removed.length === 0 && added.length === 0) return "";
    return [
        `--- ${before === undefined ? "/dev/null" : `a/${path}`}`,
        `+++ ${after === undefined ? "/dev/null" : `b/${path}`}`,
        `@@ -${head + 1},${removed.length} +${head + 1},${added.length} @@`,
        ...removed.map((line) => `-${line}`),
        ...added.map((line) => `+${line}`),
    ].join("\n");
}

/** The files of an item as an ask shows them: each path with the SHA-256 of its content, in path order. */
export function fileListOf(files: Readonly<Record<string, string | Uint8Array>>): string {
    return Object.keys(files)
        .sort()
        .map((path) => `${path}  sha256:${sha256(files[path] ?? "")}`)
        .join("\n");
}

/**
 * An ask whose grant key holds the hash of the command and the detail. Thus an `always` answer covers only the same
 * change, and a later different change asks again.
 */
export function contentAsk(title: string, command: string, detail: string, grantScope: AskRequest["grantScope"]): AskRequest {
    return { title, command, detail, grantKey: `content:${sha256(`${command}\n${detail}`)}`, grantScope };
}
