import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
    buildCustomTemplateVersion,
    MAX_ITEM_FILE_BYTES,
    MAX_ITEM_FILES,
    TEMPLATE_ID_RE,
    type CustomTemplateSummary,
    type CustomTemplateVersion,
    type TemplateCatalog,
    type TemplateGap,
} from "@inflexa-ai/harness";
import { err, ok, type Result } from "neverthrow";

import { mkdirResult, writeFileResult } from "../../lib/fs.ts";

export const PIN_MARKER = ".pinned";
/** The limits of a template version: the limits of an item of the shared import pipeline. */
export const MAX_TEMPLATE_FILES = MAX_ITEM_FILES;
export const MAX_TEMPLATE_FILE_BYTES = MAX_ITEM_FILE_BYTES;

export type TemplateReadError =
    | { readonly type: "dir_missing"; readonly path: string }
    | { readonly type: "linked_entry"; readonly path: string; readonly entry: string }
    | { readonly type: "too_many_files"; readonly path: string; readonly limit: number }
    | { readonly type: "file_too_large"; readonly path: string; readonly entry: string; readonly limit: number }
    | { readonly type: "not_text_file"; readonly path: string; readonly entry: string }
    | { readonly type: "io_failed"; readonly op: string; readonly cause: unknown };

export type StoredTemplateVersion =
    | {
          readonly status: "ok";
          readonly id: string;
          readonly version: number;
          readonly directory: string;
          readonly pinned: boolean;
          readonly modifiedAt?: string;
          readonly files: readonly string[];
          readonly template: CustomTemplateVersion;
          readonly templateMarkdown: string;
          readonly gaps: readonly TemplateGap[];
      }
    | {
          readonly status: "invalid";
          readonly id: string;
          readonly version: number;
          readonly directory: string;
          readonly pinned: boolean;
          readonly modifiedAt?: string;
          readonly files: readonly string[];
          readonly label?: string;
          readonly description?: string;
          readonly language?: "R" | "python";
          readonly realizes: readonly string[];
          readonly packages: readonly string[];
          readonly entrypoint?: string;
          readonly notes?: string;
          readonly templateMarkdown: string;
          readonly gaps: readonly TemplateGap[];
      };

export type StoredTemplateGroup = {
    readonly id: string;
    readonly versions: readonly StoredTemplateVersion[];
    readonly latest: StoredTemplateVersion;
};

function isPositiveIntegerName(name: string): boolean {
    if (name.length === 0 || name.startsWith("0")) return false;
    for (let i = 0; i < name.length; i += 1) {
        const ch = name.charCodeAt(i);
        if (ch < 48 || ch > 57) return false;
    }
    return Number.isSafeInteger(Number(name));
}

function isUtf8Text(bytes: Buffer): boolean {
    // Reject NUL bytes (binary indicator) and invalid UTF-8 sequences via fatal TextDecoder.
    if (bytes.includes(0)) return false;
    try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return true;
    } catch {
        return false;
    }
}

export function insideTemplateDir(directory: string, relativePath: string): string | undefined {
    if (relativePath.length === 0 || isAbsolute(relativePath)) return undefined;
    const normalized = relativePath.replaceAll("\\", "/");
    if (normalized === PIN_MARKER || normalized.startsWith(`${PIN_MARKER}/`) || normalized.endsWith(`/${PIN_MARKER}`)) return undefined;
    const root = resolve(directory);
    const target = resolve(root, normalized);
    return target.startsWith(root + sep) ? target : undefined;
}

export function collectTemplateDirFiles(directory: string): Result<Readonly<Record<string, string>>, TemplateReadError> {
    if (!existsSync(directory)) return err({ type: "dir_missing", path: directory });
    let rootStat;
    try {
        rootStat = lstatSync(directory);
    } catch (cause) {
        return err({ type: "io_failed", op: `stat ${directory}`, cause });
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return err({ type: "dir_missing", path: directory });
    }

    const files: Record<string, string> = {};
    let entryCount = 0;

    const walk = (current: string): Result<void, TemplateReadError> => {
        let entries;
        try {
            entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        } catch (cause) {
            return err({ type: "io_failed", op: `read ${current}`, cause });
        }
        for (const entry of entries) {
            const full = join(current, entry.name);
            const rel = relative(directory, full).split(sep).join("/");
            if (rel === PIN_MARKER) continue;
            let info;
            try {
                info = lstatSync(full);
            } catch (cause) {
                return err({ type: "io_failed", op: `stat ${full}`, cause });
            }
            if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
                return err({ type: "linked_entry", path: directory, entry: rel });
            }
            entryCount += 1;
            if (entryCount > MAX_TEMPLATE_FILES) {
                return err({ type: "too_many_files", path: directory, limit: MAX_TEMPLATE_FILES });
            }
            if (info.isDirectory()) {
                const sub = walk(full);
                if (sub.isErr()) return sub;
                continue;
            }
            if (info.size > MAX_TEMPLATE_FILE_BYTES) {
                return err({ type: "file_too_large", path: directory, entry: rel, limit: MAX_TEMPLATE_FILE_BYTES });
            }
            let raw: Buffer;
            try {
                raw = readFileSync(full);
            } catch (cause) {
                return err({ type: "io_failed", op: `read ${full}`, cause });
            }
            if (!isUtf8Text(raw)) {
                return err({ type: "not_text_file", path: directory, entry: rel });
            }
            files[rel] = raw.toString("utf8");
        }
        return ok(undefined);
    };

    const walked = walk(directory);
    if (walked.isErr()) return err(walked.error);
    return ok(files);
}

export function readStoredTemplateVersion(directory: string, expectedId: string, version: number): StoredTemplateVersion | undefined {
    if (!existsSync(directory)) return undefined;
    const pinned = existsSync(join(directory, PIN_MARKER));
    let modifiedAt: string | undefined;
    try {
        const mdPath = join(directory, "TEMPLATE.md");
        const st = statSync(existsSync(mdPath) ? mdPath : directory);
        modifiedAt = st.mtime.toISOString();
    } catch {
        modifiedAt = undefined;
    }

    const collected = collectTemplateDirFiles(directory);
    if (collected.isErr()) {
        const reason = collected.error.type;
        const message =
            collected.error.type === "linked_entry"
                ? `Entry "${collected.error.entry}" is a symlink or special file.`
                : collected.error.type === "too_many_files"
                  ? `Template folder has more than ${collected.error.limit} entries.`
                  : collected.error.type === "file_too_large"
                    ? `File "${collected.error.entry}" exceeds ${collected.error.limit} bytes.`
                    : collected.error.type === "not_text_file"
                      ? `File "${collected.error.entry}" is not UTF-8 text.`
                      : `Template folder could not be read.`;
        return {
            status: "invalid",
            id: expectedId,
            version,
            directory,
            pinned,
            modifiedAt,
            files: [],
            realizes: [],
            packages: [],
            templateMarkdown: "",
            gaps: [{ reason, message }],
        };
    }

    const filesMap = collected.value;
    const fileNames = Object.keys(filesMap).sort();
    const templateMarkdown = filesMap["TEMPLATE.md"];
    if (templateMarkdown === undefined) {
        return {
            status: "invalid",
            id: expectedId,
            version,
            directory,
            pinned,
            modifiedAt,
            files: fileNames,
            realizes: [],
            packages: [],
            templateMarkdown: "",
            gaps: [{ reason: "missing_template_md", message: "Template folder must contain a TEMPLATE.md file." }],
        };
    }

    const built = buildCustomTemplateVersion({ expectedId, version, templateMarkdown, files: filesMap });
    if (built.ok) {
        return {
            status: "ok",
            id: built.template.id,
            version,
            directory,
            pinned,
            modifiedAt,
            files: fileNames,
            template: built.template,
            templateMarkdown,
            gaps: [],
        };
    }

    return {
        status: "invalid",
        id: expectedId,
        version,
        directory,
        pinned,
        modifiedAt,
        files: fileNames,
        label: built.label,
        description: built.description,
        language: built.language,
        realizes: built.realizes,
        packages: built.packages,
        entrypoint: built.entrypoint,
        notes: built.notes,
        templateMarkdown,
        gaps: built.gaps,
    };
}

export function readTemplateGroups(templatesDir: string): readonly StoredTemplateGroup[] {
    if (!existsSync(templatesDir)) return [];
    let entries;
    try {
        entries = readdirSync(templatesDir, { withFileTypes: true });
    } catch {
        return [];
    }
    const groups: StoredTemplateGroup[] = [];
    for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!TEMPLATE_ID_RE.test(entry.name)) continue;
        const idDir = join(templatesDir, entry.name);
        let versionEntries;
        try {
            versionEntries = readdirSync(idDir, { withFileTypes: true });
        } catch {
            continue;
        }
        const versions: StoredTemplateVersion[] = [];
        for (const verEntry of versionEntries) {
            if (!verEntry.isDirectory() || !isPositiveIntegerName(verEntry.name)) continue;
            const versionNumber = Number(verEntry.name);
            const loaded = readStoredTemplateVersion(join(idDir, verEntry.name), entry.name, versionNumber);
            if (loaded !== undefined) versions.push(loaded);
        }
        if (versions.length === 0) continue;
        versions.sort((a, b) => a.version - b.version);
        const latest = versions[versions.length - 1];
        if (latest !== undefined) groups.push({ id: entry.name, versions, latest });
    }
    return groups;
}

export function writeTemplateFiles(
    targetDir: string,
    files: Readonly<Record<string, string>>,
): Result<void, { readonly type: "io_failed"; readonly op: string; readonly cause: unknown }> {
    const madeRoot = mkdirResult(targetDir, `make ${targetDir}`).mapErr((cause) => ({ type: "io_failed" as const, op: `make ${targetDir}`, cause }));
    if (madeRoot.isErr()) return madeRoot;
    for (const [rel, content] of Object.entries(files)) {
        const dest = insideTemplateDir(targetDir, rel);
        if (dest === undefined) continue;
        const parent = dirname(dest);
        const madeParent = mkdirResult(parent, `make ${parent}`).mapErr((cause) => ({ type: "io_failed" as const, op: `make ${parent}`, cause }));
        if (madeParent.isErr()) return madeParent;
        const wrote = writeFileResult(dest, content, `write ${dest}`).mapErr((cause) => ({ type: "io_failed" as const, op: `write ${dest}`, cause }));
        if (wrote.isErr()) return wrote;
    }
    return ok(undefined);
}

/** The templates of the directory. A pin freezes a version, thus the next edit of it makes a new version. */
/** The templates of the install. Each template belongs to the user of the install, thus `get` never gives `not_shared`. */
export function createDirectoryTemplateCatalog(templatesDir: string): Omit<TemplateCatalog, "get"> & {
    readonly get: (id: string, version: number) => Promise<CustomTemplateVersion | undefined>;
    readonly pin: NonNullable<TemplateCatalog["pin"]>;
} {
    return {
        list: () => {
            const groups = readTemplateGroups(templatesDir);
            const summaries: CustomTemplateSummary[] = [];
            for (const group of groups) {
                // Expose the highest valid version so an invalid v(n+1) never hides a valid v(n).
                let best: Extract<StoredTemplateVersion, { status: "ok" }> | undefined;
                for (const version of group.versions) {
                    if (version.status === "ok") best = version;
                }
                if (best === undefined) continue;
                const { id, version, label, description, language, realizes, packages, notes } = best.template;
                summaries.push({ id, version, label, description, language, realizes, packages, notes });
            }
            return Promise.resolve(summaries);
        },
        get: (id, version) => {
            if (!TEMPLATE_ID_RE.test(id) || !Number.isSafeInteger(version) || version < 1) {
                return Promise.resolve(undefined);
            }
            const dir = join(templatesDir, id, String(version));
            const loaded = readStoredTemplateVersion(dir, id, version);
            return Promise.resolve(loaded?.status === "ok" ? loaded.template : undefined);
        },
        pin: async (id, version) => {
            if (!TEMPLATE_ID_RE.test(id) || !Number.isSafeInteger(version) || version < 1) return;
            const dir = join(templatesDir, id, String(version));
            if (!existsSync(dir)) return;
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, PIN_MARKER), `${new Date().toISOString()}\n`, "utf8");
        },
    };
}
