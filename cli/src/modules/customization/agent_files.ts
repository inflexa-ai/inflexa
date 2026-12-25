import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { checkAgentFile, type AgentFile, type KnownReferences } from "@inflexa-ai/harness";

import { sha256Of } from "../../lib/hash.ts";

/** An agent file with the digest of the bytes that its definition comes from. */
export type StoredAgentFile = AgentFile & { readonly digest: string };

/**
 * Each `*.md` file of the agents directory, checked. Two files can give one id only through a case difference on a
 * file system that keeps case, thus a repeated id marks each of its files as a draft. An absent directory has no
 * agents, which is the state of a new install.
 */
export function readAgentFiles(dir: string, known: KnownReferences): readonly StoredAgentFile[] {
    let names: string[];
    try {
        names = readdirSync(dir).filter((name) => name.endsWith(".md"));
    } catch {
        return [];
    }
    const files = names.sort().flatMap((name) => {
        const path = join(dir, name);
        let bytes: Buffer;
        try {
            bytes = readFileSync(path);
        } catch {
            return [];
        }
        return [{ ...checkAgentFile(basename(name, ".md"), path, bytes.toString("utf8"), known), digest: sha256Of(bytes) }];
    });
    const counts = new Map<string, number>();
    for (const file of files) counts.set(file.id.toLowerCase(), (counts.get(file.id.toLowerCase()) ?? 0) + 1);
    return files.map((file): StoredAgentFile => {
        if ((counts.get(file.id.toLowerCase()) ?? 0) < 2) return file;
        const gaps = file.status === "draft" ? file.gaps : [];
        return { status: "draft", id: file.id, path: file.path, gaps: [...gaps, { type: "duplicate_id" }], definition: file.definition, digest: file.digest };
    });
}
