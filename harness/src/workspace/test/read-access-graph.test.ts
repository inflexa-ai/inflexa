/**
 * The module graph of the host reads: only the modules of this list import a read function of `node:fs`. A path that
 * an agent or a person names reaches the bytes of a file only through `ReadAccess` (`workspace/read-access.ts`), thus a
 * new module that reads the file system directly fails here, and a reviewer decides whether it reads such a path.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import ts from "typescript";

const SRC = join(import.meta.dir, "..", "..");

/** Each module that can import a read function of `node:fs`, with the reason that no agent or person names its path. */
const DIRECT_READERS: Readonly<Record<string, string>> = {
    "workspace/confined-open.ts": "the confinement rule of the access component itself",
    "lib/fs-helpers.ts": "helpers over a path that their caller decided, for example the hash of a decided file",
    "catalog/skill-files.ts": "the files of the skill store of the host",
    "execution/post-step.ts": "the walk of the step directory that the harness made, for the manifest of the step",
    "execution/run-synthesis.ts": "the summaries and the synthesis of a run of the own tree, at paths that the harness builds from safe ids",
    "input-scan/enrich.ts": "the decoder script of the harness",
    "lib/host-workers.ts": "the entry of the heavy workers inside the executable of the host, which a child process needs as a file",
    "lib/svg-png.ts": "the picture library and its fonts, at the paths of the report assets",
    "report-render/export-files.ts": "the fonts and the scripts of the HTML file, at the paths of the report assets",
    "report-render/gallery/gallery.ts": "the fixed tables of the design gallery",
    "sandbox/cpu-files.ts": "the cgroup files of the host",
    "sandbox/farm.ts": "the lock file of a farm, at the path that the embedder gives",
    "sandbox/image-packages.ts": "the image record of the package store, at the path that the embedder gives",
    "tools/research/clone-github-repo.ts": "the files of a clone that the tool itself downloaded",
    "tools/sandbox/download-ref.ts": "the reference store, which has its own confinement and is not a part of the project view",
    "tools/sandbox/list-available-refs.ts": "the reference store, which has its own confinement and is not a part of the project view",
    "tools/sandbox/ref-mounts.ts": "the reference store, which has its own confinement and is not a part of the project view",
    "tools/script/archive.ts": "the extraction of an archive into the scratch directory of a script: it opens its targets for a write",
    "tools/script/run-script.ts": "the QuickJS wasm of the VM, at the path that the embedder gives as `ScriptRuntime.wasmPath`",
    "tools/script/scratch.ts": "the listing of the scratch directory of a conversation, at a path that the harness builds",
    "tools/workspace/mutator.ts": "the landing of a confined write: it opens its staging file for a write",
};

const READ_FUNCTIONS = new Set([
    "readFile",
    "readFileSync",
    "open",
    "openSync",
    "createReadStream",
    "readdir",
    "readdirSync",
    "opendir",
    "opendirSync",
    "readSync",
]);

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === "test" || entry.name === "__tests__" || entry.name === "__fixtures__" ? [] : sourceFiles(path);
        return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
    });
}

/** Whether a module imports a read function of `node:fs`, or the whole module, which holds each of them. */
function readsTheFileSystem(text: string): boolean {
    const source = ts.createSourceFile("module.ts", text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    return source.statements.some((statement) => {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return false;
        if (statement.moduleSpecifier.text !== "node:fs" && statement.moduleSpecifier.text !== "node:fs/promises") return false;
        const clause = statement.importClause;
        if (clause === undefined || clause.phaseModifier === ts.SyntaxKind.TypeKeyword) return false;
        if (clause.name !== undefined) return true;
        const bindings = clause.namedBindings;
        if (bindings === undefined) return false;
        if (ts.isNamespaceImport(bindings)) return true;
        return bindings.elements.some((element) => !element.isTypeOnly && READ_FUNCTIONS.has((element.propertyName ?? element.name).text));
    });
}

describe("the module graph of the host reads", () => {
    it("lets only the listed modules import a read function of node:fs", () => {
        const readers = sourceFiles(SRC)
            .filter((path) => readsTheFileSystem(readFileSync(path, "utf8")))
            .map((path) => relative(SRC, path).split("\\").join("/"))
            .sort();
        expect(readers).toEqual(Object.keys(DIRECT_READERS).sort());
    });

    it("a new module that reads the file system directly is named", () => {
        expect(readsTheFileSystem('import { readFile } from "node:fs/promises";')).toBe(true);
        expect(readsTheFileSystem('import * as fs from "node:fs";')).toBe(true);
        expect(readsTheFileSystem('import { open as openFile, type FileHandle } from "node:fs/promises";')).toBe(true);
        expect(readsTheFileSystem('import type { FileHandle } from "node:fs/promises";')).toBe(false);
        expect(readsTheFileSystem('import { mkdir, writeFile } from "node:fs/promises";')).toBe(false);
    });
});
