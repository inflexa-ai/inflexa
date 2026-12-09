import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { checkAgentFile, type AgentFile, type KnownReferences } from "@inflexa-ai/harness";

/**
 * Each `*.md` file of the agents directory, checked. Two files can give one id only through a case difference on a
 * file system that keeps case, thus a repeated id marks each of its files as a draft. An absent directory has no
 * agents, which is the state of a new install.
 */
export function readAgentFiles(dir: string, known: KnownReferences): readonly AgentFile[] {
    let names: string[];
    try {
        names = readdirSync(dir).filter((name) => name.endsWith(".md"));
    } catch {
        return [];
    }
    const files = names.sort().flatMap((name) => {
        const path = join(dir, name);
        let text: string;
        try {
            text = readFileSync(path, "utf8");
        } catch {
            return [];
        }
        return [checkAgentFile(basename(name, ".md"), path, text, known)];
    });
    const counts = new Map<string, number>();
    for (const file of files) counts.set(file.id.toLowerCase(), (counts.get(file.id.toLowerCase()) ?? 0) + 1);
    return files.map((file): AgentFile => {
        if ((counts.get(file.id.toLowerCase()) ?? 0) < 2) return file;
        const gaps = file.status === "draft" ? file.gaps : [];
        return { status: "draft", id: file.id, path: file.path, gaps: [...gaps, { type: "duplicate_id" }], definition: file.definition };
    });
}
