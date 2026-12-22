/**
 * The lookup of the source file of one report asset (`assets.ts`) in the installation of the harness, thus the bytes
 * are the bytes of the pinned version.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/** The resolver of a package source. It reads the installation that holds this module. */
const moduleResolver = createRequire(import.meta.url);

/**
 * The absolute path of the source file of one manifest specifier.
 *
 * A package that publishes an `exports` map refuses a subpath that the map does not name, for example a font file. The fallback then reads the specifier as a path under
 * each candidate `node_modules` directory of the resolution. Thus a file that the map hides still resolves,
 * and a specifier that names no file still fails with the resolution error of the package.
 */
export function resolveReportAssetFromInstallation(specifier: string): string {
    try {
        return moduleResolver.resolve(specifier);
    } catch (cause) {
        for (const directory of moduleResolver.resolve.paths(specifier) ?? []) {
            const candidate = join(directory, specifier);
            if (existsSync(candidate)) {
                return candidate;
            }
        }
        throw cause;
    }
}
